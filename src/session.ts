import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  formatZodError,
  IdSchema,
  type Intent,
  loadConfig,
  normalizePath,
  type Session,
  SessionSchema,
} from "./config.js";
import { isTrackedAtHead } from "./gate/git.js";
import { collectCiDeclaredFiles } from "./gate/run.js";
import { matchesAnyGlob } from "./glob.js";
import { buildIndex } from "./index/build.js";
import { importersOf, importsOf } from "./index/query.js";
import { loadInvariants, saveIntent } from "./intent/load.js";
import { checkIntentSentences } from "./intent/vague.js";

export const GITIGNORE_WARNING = "add this line to .gitignore: .brain/cache/";

export const DeclareIntentInputSchema = z.strictObject({
  id: z.string().trim().min(1).optional(),
  task: z.string().trim().min(1).optional(),
  scope: z.array(z.string().trim().min(1)).min(1),
  must_be_true: z.array(z.string().trim().min(1)).min(1),
  must_remain_false: z.array(z.string().trim().min(1)).min(1),
  linked_invariants: z.array(z.string().trim().min(1)).optional(),
});

export type DeclareIntentInput = z.input<typeof DeclareIntentInputSchema>;

export type LoadSessionResult =
  | { ok: true; session: Session | null }
  | { ok: false; code: "config_invalid"; error: string };

export type DeclareIntentResult =
  | { ok: true; intent: Intent; session: Session; warnings: string[] }
  | { ok: false; code: "vague_intent"; sentence: string }
  | { ok: false; code: "config_invalid"; error: string };

export type WidenScopeResult =
  | { ok: true; declared_files: string[] }
  | { ok: false; code: "widen_refused"; file: string }
  | { ok: false; code: "intent_missing" }
  | { ok: false; code: "config_invalid"; error: string };

export type RecordWriteResult =
  | { ok: true }
  | { ok: false; code: "undeclared_file"; file: string }
  | { ok: false; code: "intent_missing" };

function getSessionPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), ".brain", "cache", "session.json");
}

function isAbsoluteRepoPath(raw: string, normalized: string): boolean {
  return (
    path.isAbsolute(raw) ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(raw) ||
    /^[a-zA-Z]:/.test(normalized)
  );
}

function hasReservedPrefix(normalized: string): boolean {
  return (
    normalized === ".git" ||
    normalized.startsWith(".git/") ||
    normalized === ".brain/cache" ||
    normalized.startsWith(".brain/cache/") ||
    normalized === "node_modules" ||
    normalized.startsWith("node_modules/")
  );
}

function validateExactRepoPath(
  rawPath: string,
  denyGlobs: readonly string[],
): { ok: true; path: string } | { ok: false; path: string; reason: string } {
  const trimmed = rawPath.trim();
  const normalized = normalizePath(trimmed);

  if (trimmed.length === 0 || normalized.length === 0 || normalized === ".") {
    return { ok: false, path: normalized, reason: `Invalid path "${rawPath}"` };
  }
  if (trimmed.includes("\0")) {
    return {
      ok: false,
      path: normalized,
      reason: `Path must not contain NUL bytes: "${rawPath}"`,
    };
  }
  if (trimmed.includes("*") || trimmed.includes("?")) {
    return {
      ok: false,
      path: normalized,
      reason: `Scope path must be an exact file path, not a glob: "${normalized}"`,
    };
  }
  if (isAbsoluteRepoPath(trimmed, normalized)) {
    return {
      ok: false,
      path: normalized,
      reason: `Path must be relative to the repo root: "${normalized}"`,
    };
  }
  if (trimmed.includes("..") || normalized.includes("..")) {
    return {
      ok: false,
      path: normalized,
      reason: `Path must not contain "..": "${normalized}"`,
    };
  }
  if (hasReservedPrefix(normalized)) {
    return {
      ok: false,
      path: normalized,
      reason: `Path is inside a reserved directory: "${normalized}"`,
    };
  }
  if (matchesAnyGlob(normalized, denyGlobs)) {
    return {
      ok: false,
      path: normalized,
      reason: `Path matches scope.deny: "${normalized}"`,
    };
  }

  return { ok: true, path: normalized };
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64)
    .replace(/-+$/g, "");
}

function isBrainCacheGitignored(repoRoot: string): boolean {
  const gitignorePath = path.join(repoRoot, ".gitignore");
  let text: string;
  try {
    text = fs.readFileSync(gitignorePath, "utf8");
  } catch {
    return false;
  }

  let ignored = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) {
      continue;
    }
    const negated = line.startsWith("!");
    const pattern = (negated ? line.slice(1) : line).replace(/^\/+/, "");
    if (
      pattern === ".brain/cache" ||
      pattern === ".brain/cache/" ||
      pattern === ".brain/cache/*" ||
      pattern === ".brain/cache/**"
    ) {
      ignored = !negated;
    }
  }

  return ignored;
}

function isExistingFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function isSiblingTestOfDeclared(
  candidate: string,
  declaredFiles: readonly string[],
): boolean {
  for (const declared of declaredFiles) {
    if (
      declared.endsWith(".ts") &&
      !declared.endsWith(".test.ts") &&
      !declared.endsWith(".spec.ts") &&
      !/\.d\.[cm]?ts$/i.test(declared)
    ) {
      const stem = declared.slice(0, -".ts".length);
      if (
        candidate === `${stem}.test.ts` ||
        candidate === `${stem}.spec.ts`
      ) {
        return true;
      }
    }
  }
  return false;
}

function writeSessionFile(repoRoot: string, session: Session): void {
  const sessionPath = getSessionPath(repoRoot);
  fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
  fs.writeFileSync(
    sessionPath,
    `${JSON.stringify(session, null, 2)}\n`,
    "utf8",
  );
}

export function loadSession(repoRoot: string): LoadSessionResult {
  const sessionPath = getSessionPath(repoRoot);
  let rawText: string;
  try {
    rawText = fs.readFileSync(sessionPath, "utf8");
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: string }).code
        : undefined;
    if (code === "ENOENT") {
      return { ok: true, session: null };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: `Could not read session.json: ${message}`,
    };
  }

  let raw: unknown;
  try {
    raw = JSON.parse(rawText);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid session.json: ${message}`,
    };
  }

  const parsed = SessionSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid session.json: ${formatZodError(parsed.error)}`,
    };
  }

  return { ok: true, session: parsed.data };
}

export async function declareIntent(
  repoRoot: string,
  input: unknown,
): Promise<DeclareIntentResult> {
  const resolvedRoot = path.resolve(repoRoot);

  const parsedInput = DeclareIntentInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: formatZodError(parsedInput.error),
    };
  }
  const data = parsedInput.data;

  const configResult = loadConfig(resolvedRoot);
  if (!configResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: configResult.error,
    };
  }
  const config = configResult.config;

  const normalizedScope: string[] = [];
  const seenScope = new Set<string>();
  for (const rawEntry of data.scope) {
    const check = validateExactRepoPath(rawEntry, config.scope.deny);
    if (!check.ok) {
      return {
        ok: false,
        code: "config_invalid",
        error: check.reason,
      };
    }
    if (!seenScope.has(check.path)) {
      seenScope.add(check.path);
      normalizedScope.push(check.path);
    }
  }

  const vagueResult = checkIntentSentences(resolvedRoot, normalizedScope, [
    ...data.must_be_true,
    ...data.must_remain_false,
  ]);
  if (!vagueResult.ok) {
    return {
      ok: false,
      code: "vague_intent",
      sentence: vagueResult.sentence,
    };
  }

  const candidateId =
    data.id !== undefined
      ? data.id
      : slugify(data.task ?? data.must_be_true[0]);
  const idParsed = IdSchema.safeParse(candidateId);
  if (!idParsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid intent id "${candidateId}": ${formatZodError(idParsed.error)}`,
    };
  }
  const id = idParsed.data;

  const invariantsResult = loadInvariants(resolvedRoot);
  if (!invariantsResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: `${invariantsResult.file}: ${invariantsResult.error}`,
    };
  }

  let linkedInvariants: string[];
  if (data.linked_invariants === undefined) {
    linkedInvariants = invariantsResult.items
      .filter((inv) =>
        normalizedScope.some((file) => matchesAnyGlob(file, inv.scope)),
      )
      .map((inv) => inv.id);
  } else {
    const knownIds = new Set(invariantsResult.items.map((inv) => inv.id));
    linkedInvariants = [];
    const seenInv = new Set<string>();
    for (const invId of data.linked_invariants) {
      if (!knownIds.has(invId)) {
        return {
          ok: false,
          code: "config_invalid",
          error: `Unknown invariant "${invId}"`,
        };
      }
      if (!seenInv.has(invId)) {
        seenInv.add(invId);
        linkedInvariants.push(invId);
      }
    }
  }

  const intentRelPath = normalizePath(`.brain/intents/${id}.yaml`);
  const intentAbsPath = path.join(
    resolvedRoot,
    ".brain",
    "intents",
    `${id}.yaml`,
  );
  if (
    fs.existsSync(intentAbsPath) &&
    (await isTrackedAtHead(resolvedRoot, intentRelPath))
  ) {
    return {
      ok: false,
      code: "config_invalid",
      error: "intent already exists in git; choose a new id",
    };
  }

  const saveResult = saveIntent(resolvedRoot, {
    id,
    scope: normalizedScope,
    must_be_true: data.must_be_true,
    must_remain_false: data.must_remain_false,
    linked_invariants: linkedInvariants,
    status: "active",
  });
  if (!saveResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: saveResult.error,
    };
  }

  const declaredSet = collectCiDeclaredFiles(
    resolvedRoot,
    saveResult.intent,
    saveResult.path,
  );
  declaredSet.delete(saveResult.path);
  const declaredFiles = [...declaredSet].filter(
    (file) => !matchesAnyGlob(file, config.scope.deny),
  );

  const sessionParsed = SessionSchema.safeParse({
    id: saveResult.intent.id,
    declared_files: declaredFiles,
    intent_path: saveResult.path,
    opened_at: new Date().toISOString(),
  });
  if (!sessionParsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid session: ${formatZodError(sessionParsed.error)}`,
    };
  }

  writeSessionFile(resolvedRoot, sessionParsed.data);

  const warnings: string[] = [];
  if (!isBrainCacheGitignored(resolvedRoot)) {
    warnings.push(GITIGNORE_WARNING);
  }

  return {
    ok: true,
    intent: saveResult.intent,
    session: sessionParsed.data,
    warnings,
  };
}

export function widenScope(repoRoot: string, file: string): WidenScopeResult {
  const resolvedRoot = path.resolve(repoRoot);

  const sessionResult = loadSession(resolvedRoot);
  if (!sessionResult.ok || sessionResult.session === null) {
    return { ok: false, code: "intent_missing" };
  }
  const session = sessionResult.session;

  const configResult = loadConfig(resolvedRoot);
  if (!configResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: configResult.error,
    };
  }
  const config = configResult.config;

  try {
    buildIndex(resolvedRoot);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: message,
    };
  }

  const rawFile = typeof file === "string" ? file : "";
  const pathCheck = validateExactRepoPath(rawFile, config.scope.deny);
  if (!pathCheck.ok) {
    return {
      ok: false,
      code: "widen_refused",
      file: pathCheck.path,
    };
  }
  const candidate = pathCheck.path;

  if (session.declared_files.includes(candidate)) {
    return {
      ok: true,
      declared_files: [...session.declared_files],
    };
  }

  const absCandidate = path.resolve(resolvedRoot, candidate);
  const declaredSet = new Set(session.declared_files);

  let allowed = false;
  if (isExistingFile(absCandidate)) {
    const fileImports = importsOf(resolvedRoot, candidate);
    const fileImporters = importersOf(resolvedRoot, candidate);
    if (
      fileImports.some((target) => declaredSet.has(target)) ||
      fileImporters.some((source) => declaredSet.has(source))
    ) {
      allowed = true;
    }
  }

  if (!allowed && isSiblingTestOfDeclared(candidate, session.declared_files)) {
    allowed = true;
  }

  if (!allowed) {
    return {
      ok: false,
      code: "widen_refused",
      file: candidate,
    };
  }

  const updatedParsed = SessionSchema.safeParse({
    id: session.id,
    declared_files: [...session.declared_files, candidate],
    intent_path: session.intent_path,
    opened_at: session.opened_at,
  });
  if (!updatedParsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid session: ${formatZodError(updatedParsed.error)}`,
    };
  }

  writeSessionFile(resolvedRoot, updatedParsed.data);

  return {
    ok: true,
    declared_files: updatedParsed.data.declared_files,
  };
}

export function recordWrite(
  repoRoot: string,
  file: string,
): RecordWriteResult {
  const resolvedRoot = path.resolve(repoRoot);

  const sessionResult = loadSession(resolvedRoot);
  if (!sessionResult.ok || sessionResult.session === null) {
    return { ok: false, code: "intent_missing" };
  }
  const session = sessionResult.session;

  const normalized = normalizePath(
    typeof file === "string" ? file.trim() : "",
  );
  if (
    normalized === session.intent_path ||
    session.declared_files.includes(normalized)
  ) {
    return { ok: true };
  }

  return {
    ok: false,
    code: "undeclared_file",
    file: normalized,
  };
}
