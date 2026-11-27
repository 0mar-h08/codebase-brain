import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { normalizePath } from "../config.js";

export type ChangedFileStatus = "added" | "modified" | "deleted";

export const INDEXABLE_TS_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".mts",
  ".cts",
] as const;

export function isIndexableTsFile(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  if (/\.d\.[cm]?ts$/i.test(lower)) {
    return false;
  }
  return INDEXABLE_TS_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

export interface ChangedFile {
  path: string;
  status: ChangedFileStatus;
}

export type GitDiffResult =
  | {
      ok: true;
      headSha: string;
      baselineRef: string;
      changedFiles: ChangedFile[];
    }
  | {
      ok: false;
      error: string;
    };

export type SnapshotExportResult =
  | { ok: true }
  | { ok: false; error: string };

export type ReadFileAtRefResult =
  | { ok: true; content: string }
  | { ok: false; missing: boolean; error: string };

export type ListFilesAtRefResult =
  | { ok: true; files: string[] }
  | { ok: false; error: string };

interface GitExecResult {
  exitCode: number | null;
  stdout: Buffer;
  stderr: string;
  spawnError?: string;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isBrainCachePath(normalizedPath: string): boolean {
  return (
    normalizedPath === ".brain/cache" ||
    normalizedPath.startsWith(".brain/cache/")
  );
}

function runGit(
  repoRoot: string,
  args: readonly string[],
): Promise<GitExecResult> {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn("git", ["-c", "core.quotepath=false", ...args], {
        cwd: repoRoot,
        shell: false,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({
        exitCode: null,
        stdout: Buffer.alloc(0),
        stderr: "",
        spawnError: message,
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutChunks.push(chunk);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
    });

    child.on("error", (err) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        exitCode: null,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
        spawnError: err.message,
      });
    });

    child.on("close", (code) => {
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        exitCode: code,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

function splitNullTerminated(buf: Buffer): string[] {
  const text = buf.toString("utf8");
  if (text.length === 0) {
    return [];
  }
  const parts = text.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

function mapGitStatus(rawStatus: string): ChangedFileStatus {
  const code = rawStatus.charAt(0).toUpperCase();
  if (code === "A") {
    return "added";
  }
  if (code === "D") {
    return "deleted";
  }
  return "modified";
}

async function resolveCommitRef(
  repoRoot: string,
  ref: string,
): Promise<string | null> {
  const res = await runGit(repoRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    "--end-of-options",
    `${ref}^{commit}`,
  ]);
  if (res.spawnError || res.exitCode !== 0) {
    return null;
  }
  const sha = res.stdout.toString("utf8").trim();
  return sha.length > 0 ? sha : null;
}

function validateBaseRef(raw: string): string | null {
  if (raw.includes("\0")) {
    return 'Invalid base ref: must not contain a NUL character';
  }
  const trimmed = raw.trim();
  if (trimmed.startsWith("-")) {
    return `Invalid base ref "${trimmed}": must not start with "-"`;
  }
  return null;
}

export async function getGitDiff(
  repoRoot: string,
  opts: { base?: string } = {},
): Promise<GitDiffResult> {
  const resolvedRoot = path.resolve(repoRoot);

  const insideRes = await runGit(resolvedRoot, [
    "rev-parse",
    "--is-inside-work-tree",
  ]);
  if (insideRes.spawnError) {
    return {
      ok: false,
      error: `Failed to run git: ${insideRes.spawnError}`,
    };
  }
  if (
    insideRes.exitCode !== 0 ||
    insideRes.stdout.toString("utf8").trim() !== "true"
  ) {
    return {
      ok: false,
      error: `Not a git repository: ${insideRes.stderr.trim() || resolvedRoot}`,
    };
  }

  const headRes = await runGit(resolvedRoot, ["rev-parse", "--verify", "HEAD"]);
  if (headRes.spawnError || headRes.exitCode !== 0) {
    return {
      ok: false,
      error: `Repository has no valid HEAD commit: ${headRes.stderr.trim() || "unborn HEAD"}`,
    };
  }
  const headSha = headRes.stdout.toString("utf8").trim();

  const rawBaseInput =
    opts.base !== undefined && opts.base.length > 0
      ? opts.base
      : process.env.GITHUB_BASE_REF !== undefined &&
          process.env.GITHUB_BASE_REF.length > 0
        ? process.env.GITHUB_BASE_REF
        : undefined;

  let rawBase: string | undefined;
  if (rawBaseInput !== undefined) {
    const refError = validateBaseRef(rawBaseInput);
    if (refError !== null) {
      return { ok: false, error: refError };
    }
    const trimmed = rawBaseInput.trim();
    if (trimmed.length > 0) {
      rawBase = trimmed;
    }
  }

  let baselineRef = headSha;
  if (rawBase !== undefined) {
    let targetBaseRef: string | null = null;
    let targetBaseSha: string | null = null;
    if (!rawBase.startsWith("origin/")) {
      const originSha = await resolveCommitRef(
        resolvedRoot,
        `origin/${rawBase}`,
      );
      if (originSha !== null) {
        targetBaseRef = `origin/${rawBase}`;
        targetBaseSha = originSha;
      }
    }
    if (targetBaseSha === null) {
      const directSha = await resolveCommitRef(resolvedRoot, rawBase);
      if (directSha !== null) {
        targetBaseRef = rawBase;
        targetBaseSha = directSha;
      }
    }
    if (targetBaseSha === null || targetBaseRef === null) {
      return {
        ok: false,
        error: `Could not resolve base ref "${rawBase}" (tried origin/${rawBase} and ${rawBase})`,
      };
    }

    const mergeBaseRes = await runGit(resolvedRoot, [
      "merge-base",
      "HEAD",
      targetBaseSha,
    ]);
    if (mergeBaseRes.spawnError || mergeBaseRes.exitCode !== 0) {
      return {
        ok: false,
        error: `Could not compute merge-base between HEAD and ${targetBaseRef}: ${mergeBaseRes.stderr.trim() || "shallow clone or unrelated history"}`,
      };
    }
    baselineRef = mergeBaseRes.stdout.toString("utf8").trim();
    if (baselineRef.length === 0) {
      return {
        ok: false,
        error: `Could not compute merge-base between HEAD and ${targetBaseRef}: empty output`,
      };
    }
  }

  const diffRes = await runGit(resolvedRoot, [
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    "--end-of-options",
    baselineRef,
    "--",
  ]);
  if (diffRes.spawnError || diffRes.exitCode !== 0) {
    return {
      ok: false,
      error: `git diff failed against ${baselineRef}: ${diffRes.spawnError ?? diffRes.stderr.trim()}`,
    };
  }

  const changedMap = new Map<string, ChangedFileStatus>();
  const diffTokens = splitNullTerminated(diffRes.stdout);
  for (let i = 0; i + 1 < diffTokens.length; i += 2) {
    const rawStatus = diffTokens[i];
    const rawPath = diffTokens[i + 1];
    const normalized = normalizePath(rawPath);
    if (normalized.length === 0 || isBrainCachePath(normalized)) {
      continue;
    }
    changedMap.set(normalized, mapGitStatus(rawStatus));
  }

  const untrackedRes = await runGit(resolvedRoot, [
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ]);
  if (untrackedRes.spawnError || untrackedRes.exitCode !== 0) {
    return {
      ok: false,
      error: `git ls-files failed: ${untrackedRes.spawnError ?? untrackedRes.stderr.trim()}`,
    };
  }

  for (const rawPath of splitNullTerminated(untrackedRes.stdout)) {
    const normalized = normalizePath(rawPath);
    if (normalized.length === 0 || isBrainCachePath(normalized)) {
      continue;
    }
    if (!changedMap.has(normalized)) {
      changedMap.set(normalized, "added");
    }
  }

  const changedFiles: ChangedFile[] = [...changedMap.entries()]
    .sort(([a], [b]) => compareStrings(a, b))
    .map(([filePath, status]) => ({ path: filePath, status }));

  return {
    ok: true,
    headSha,
    baselineRef,
    changedFiles,
  };
}

export async function exportBaselineSnapshot(
  repoRoot: string,
  baselineRef: string,
  destDir: string,
): Promise<SnapshotExportResult> {
  const resolvedRoot = path.resolve(repoRoot);

  const listRes = await runGit(resolvedRoot, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    baselineRef,
  ]);
  if (listRes.spawnError || listRes.exitCode !== 0) {
    return {
      ok: false,
      error: `git ls-tree failed for ${baselineRef}: ${listRes.spawnError ?? listRes.stderr.trim()}`,
    };
  }

  const trackedPaths = splitNullTerminated(listRes.stdout)
    .map(normalizePath)
    .filter((p) => {
      if (p.length === 0 || isBrainCachePath(p)) {
        return false;
      }
      if (p.split("/").includes("node_modules")) {
        return false;
      }
      if (p.toLowerCase().endsWith(".json")) {
        return true;
      }
      return isIndexableTsFile(p);
    })
    .sort(compareStrings);

  for (const relPath of trackedPaths) {
    const showRes = await runGit(resolvedRoot, [
      "show",
      "--end-of-options",
      `${baselineRef}:${relPath}`,
    ]);
    if (showRes.spawnError || showRes.exitCode !== 0) {
      return {
        ok: false,
        error: `git show failed for ${baselineRef}:${relPath}: ${showRes.spawnError ?? showRes.stderr.trim()}`,
      };
    }

    const outPath = path.join(destDir, ...relPath.split("/"));
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, showRes.stdout);
  }

  return { ok: true };
}

export async function readFileAtRef(
  repoRoot: string,
  ref: string,
  relPath: string,
): Promise<ReadFileAtRefResult> {
  const resolvedRoot = path.resolve(repoRoot);
  const normalized = normalizePath(relPath);

  const checkRes = await runGit(resolvedRoot, [
    "ls-tree",
    "--name-only",
    "-z",
    ref,
    "--",
    normalized,
  ]);
  if (checkRes.spawnError || checkRes.exitCode !== 0) {
    return {
      ok: false,
      missing: false,
      error: `git ls-tree failed for ${ref}:${normalized}: ${checkRes.spawnError ?? checkRes.stderr.trim()}`,
    };
  }

  const found = splitNullTerminated(checkRes.stdout).map(normalizePath);
  if (!found.includes(normalized)) {
    return {
      ok: false,
      missing: true,
      error: `${normalized} does not exist at ${ref}`,
    };
  }

  const showRes = await runGit(resolvedRoot, [
    "show",
    "--end-of-options",
    `${ref}:${normalized}`,
  ]);
  if (showRes.spawnError || showRes.exitCode !== 0) {
    return {
      ok: false,
      missing: false,
      error: `git show failed for ${ref}:${normalized}: ${showRes.spawnError ?? showRes.stderr.trim()}`,
    };
  }

  return { ok: true, content: showRes.stdout.toString("utf8") };
}

export async function listDirectYamlFilesAtRef(
  repoRoot: string,
  ref: string,
  relDir: string,
): Promise<ListFilesAtRefResult> {
  const resolvedRoot = path.resolve(repoRoot);
  const normalizedDir = normalizePath(relDir);
  const prefix = `${normalizedDir}/`;

  const listRes = await runGit(resolvedRoot, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    ref,
    "--",
    normalizedDir,
  ]);
  if (listRes.spawnError || listRes.exitCode !== 0) {
    return {
      ok: false,
      error: `git ls-tree failed for ${ref}:${normalizedDir}: ${listRes.spawnError ?? listRes.stderr.trim()}`,
    };
  }

  const files = splitNullTerminated(listRes.stdout)
    .map(normalizePath)
    .filter((p) => {
      if (!p.startsWith(prefix) || !p.endsWith(".yaml")) {
        return false;
      }
      const rest = p.slice(prefix.length);
      return rest.length > ".yaml".length && !rest.includes("/");
    })
    .sort(compareStrings);

  return { ok: true, files };
}

export async function isTrackedAtHead(
  repoRoot: string,
  filePath: string,
): Promise<boolean> {
  const resolvedRoot = path.resolve(repoRoot);
  const normalized = normalizePath(filePath);
  if (normalized.length === 0) {
    return false;
  }

  const checkRes = await runGit(resolvedRoot, [
    "ls-tree",
    "-r",
    "--name-only",
    "-z",
    "HEAD",
    "--",
    normalized,
  ]);
  if (checkRes.spawnError || checkRes.exitCode !== 0) {
    return false;
  }

  const found = splitNullTerminated(checkRes.stdout).map(normalizePath);
  return found.includes(normalized);
}
