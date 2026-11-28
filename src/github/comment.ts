import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { GateResult } from "../gate/run.js";

export const COMMENT_MARKER = "<!-- codebase-brain -->";
export const DEFAULT_GITHUB_API_URL = "https://api.github.com";
export const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_COMMENT_PAGES = 100;

export interface BuildCommentOptions {
  sha?: string;
}

export interface PostCommentOptions {
  body: string;
  repository: string;
  prNumber: number;
  token: string;
  apiUrl?: string;
  timeoutMs?: number;
}

export type PostCommentResult =
  | { ok: true; action: "created" | "updated"; commentId: number }
  | { ok: false; error: string };

const GateSummarySchema = z.strictObject({
  intent: z.string(),
  files: z.string(),
  copies: z.string(),
  tests: z.string(),
});

const GatePassSchema = z.strictObject({
  ok: z.literal(true),
  summary: GateSummarySchema,
});

const GateFailureSchema = z.discriminatedUnion("code", [
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("config_invalid"),
    error: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("intent_missing"),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("vague_intent"),
    sentence: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("undeclared_file"),
    file: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("duplicate_of"),
    file: z.string(),
    match: z.strictObject({
      file: z.string(),
      name: z.string(),
    }),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("invariant_failed"),
    id: z.string(),
    output: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("tests_failed"),
    output: z.string(),
  }),
  z.strictObject({
    ok: z.literal(false),
    code: z.literal("tests_not_run"),
    command: z.array(z.string()),
  }),
]);

const GateResultSchema = z.union([GatePassSchema, GateFailureSchema]);

export function sanitizeText(raw: string, maxLength: number): string {
  const cleaned = raw
    .replace(/[\u0000-\u001F\u007F-\u009F\u2028\u2029]/g, " ")
    .replace(/[`<>]/g, "")
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length <= maxLength) {
    return cleaned;
  }
  if (maxLength <= 3) {
    return cleaned.slice(0, maxLength);
  }
  return `${cleaned.slice(0, maxLength - 3)}...`;
}

function formatCodeSpan(raw: string, maxLength: number): string {
  const sanitized = sanitizeText(raw, maxLength);
  return `\`${sanitized.length > 0 ? sanitized : "(empty)"}\``;
}

function formatShortSha(sha: string | undefined): string {
  if (!sha) {
    return "unknown";
  }
  const cleaned = sanitizeText(sha, 40).replace(/[^a-zA-Z0-9]/g, "");
  if (cleaned.length === 0) {
    return "unknown";
  }
  return cleaned.slice(0, 7);
}

export function buildComment(
  result: GateResult,
  opts: BuildCommentOptions = {},
): string {
  const header = [COMMENT_MARKER, "Codebase Brain", ""];

  if (result.ok) {
    const intentSpan = formatCodeSpan(result.summary.intent, 500);
    const filesSpan = formatCodeSpan(result.summary.files, 500);
    const testsText = sanitizeText(result.summary.tests, 200);
    const shortSha = formatShortSha(opts.sha);

    return [
      ...header,
      `Intent: ${intentSpan}`,
      `Files: ${filesSpan}`,
      "Copies: none",
      `Tests: ${testsText} on ${shortSha}`,
    ].join("\n");
  }

  const safeCode = sanitizeText(result.code, 64);
  const lines = [...header, `Blocked: ${safeCode}`];

  switch (result.code) {
    case "undeclared_file":
      if (result.file.length > 0) {
        lines.push(`Path: ${formatCodeSpan(result.file, 200)}`);
      }
      break;
    case "duplicate_of":
      if (result.file.length > 0 && result.match.file.length > 0) {
        lines.push(
          `Path: ${formatCodeSpan(result.file, 200)} (copy of ${formatCodeSpan(result.match.file, 200)})`,
        );
      } else if (result.file.length > 0) {
        lines.push(`Path: ${formatCodeSpan(result.file, 200)}`);
      }
      break;
    case "vague_intent":
      if (result.sentence.length > 0) {
        lines.push(`Sentence: ${formatCodeSpan(result.sentence, 200)}`);
      }
      break;
    case "invariant_failed":
      if (result.id.length > 0) {
        lines.push(`Invariant: ${formatCodeSpan(result.id, 200)}`);
      }
      break;
    case "tests_not_run":
      if (result.command.length > 0) {
        lines.push(`Command: ${formatCodeSpan(result.command.join(" "), 200)}`);
      }
      break;
    case "tests_failed":
      lines.push("Details: see the job log.");
      break;
    case "config_invalid":
      if (result.error.length > 0) {
        lines.push(`Error: ${formatCodeSpan(result.error, 300)}`);
      }
      break;
    case "intent_missing":
      lines.push(
        "Details: add an intent file under .brain/intents/ in this pull request.",
      );
      break;
  }

  return lines.join("\n");
}

function redactToken(text: string, token: string): string {
  const oneLine = text.replace(/\r?\n/g, " ").trim();
  if (token.length === 0) {
    return oneLine;
  }
  return oneLine.split(token).join("[REDACTED]");
}

interface GitHubIssueComment {
  id?: unknown;
  body?: unknown;
  user?: {
    type?: unknown;
    login?: unknown;
  } | null;
}

function isMatchingBotComment(
  comment: GitHubIssueComment,
): comment is { id: number; body: string } {
  return (
    typeof comment.id === "number" &&
    Number.isInteger(comment.id) &&
    typeof comment.body === "string" &&
    comment.body.includes(COMMENT_MARKER) &&
    comment.user !== null &&
    comment.user !== undefined &&
    typeof comment.user === "object" &&
    comment.user.type === "Bot" &&
    comment.user.login === "github-actions[bot]"
  );
}

export async function postComment(
  options: PostCommentOptions,
): Promise<PostCommentResult> {
  const { body, repository, prNumber, token } = options;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const apiUrl = (options.apiUrl ?? DEFAULT_GITHUB_API_URL).replace(/\/+$/, "");

  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository)) {
    return {
      ok: false,
      error: `Invalid repository format: ${sanitizeText(repository, 100)}`,
    };
  }
  if (!Number.isInteger(prNumber) || prNumber <= 0) {
    return { ok: false, error: "Invalid pull request number" };
  }
  if (token.length === 0) {
    return { ok: false, error: "Missing GITHUB_TOKEN" };
  }

  const baseHeaders: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "codebase-brain",
  };

  try {
    let existingCommentId: number | null = null;

    for (let page = 1; page <= MAX_COMMENT_PAGES; page += 1) {
      const listUrl = `${apiUrl}/repos/${repository}/issues/${prNumber}/comments?per_page=100&page=${page}`;
      const listRes = await fetch(listUrl, {
        method: "GET",
        headers: baseHeaders,
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!listRes.ok) {
        return {
          ok: false,
          error: `GitHub API list comments failed with HTTP ${listRes.status}`,
        };
      }

      const parsed = (await listRes.json()) as unknown;
      if (!Array.isArray(parsed)) {
        return {
          ok: false,
          error: "GitHub API returned non-array comments payload",
        };
      }

      for (const item of parsed as GitHubIssueComment[]) {
        if (isMatchingBotComment(item)) {
          existingCommentId = item.id;
          break;
        }
      }

      if (existingCommentId !== null || parsed.length < 100) {
        break;
      }
    }

    if (existingCommentId !== null) {
      const patchUrl = `${apiUrl}/repos/${repository}/issues/comments/${existingCommentId}`;
      const patchRes = await fetch(patchUrl, {
        method: "PATCH",
        headers: {
          ...baseHeaders,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ body }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!patchRes.ok) {
        return {
          ok: false,
          error: `GitHub API update comment failed with HTTP ${patchRes.status}`,
        };
      }

      return {
        ok: true,
        action: "updated",
        commentId: existingCommentId,
      };
    }

    const postUrl = `${apiUrl}/repos/${repository}/issues/${prNumber}/comments`;
    const postRes = await fetch(postUrl, {
      method: "POST",
      headers: {
        ...baseHeaders,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ body }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!postRes.ok) {
      return {
        ok: false,
        error: `GitHub API create comment failed with HTTP ${postRes.status}`,
      };
    }

    const created = (await postRes.json()) as { id?: unknown };
    const commentId = typeof created.id === "number" ? created.id : 0;
    return {
      ok: true,
      action: "created",
      commentId,
    };
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      error: redactToken(`GitHub API request failed: ${raw}`, token),
    };
  }
}

interface ParsedEventMetadata {
  prNumber: number | null;
  headSha: string | undefined;
  repository: string | undefined;
}

function readEventMetadata(eventPath: string | undefined): ParsedEventMetadata {
  if (!eventPath) {
    return { prNumber: null, headSha: undefined, repository: undefined };
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(eventPath, "utf8");
  } catch {
    return { prNumber: null, headSha: undefined, repository: undefined };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { prNumber: null, headSha: undefined, repository: undefined };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { prNumber: null, headSha: undefined, repository: undefined };
  }

  const event = parsed as {
    pull_request?: {
      number?: unknown;
      head?: { sha?: unknown };
    };
    repository?: { full_name?: unknown };
  };

  const prNumber =
    typeof event.pull_request?.number === "number" &&
    Number.isInteger(event.pull_request.number) &&
    event.pull_request.number > 0
      ? event.pull_request.number
      : null;

  const headSha =
    typeof event.pull_request?.head?.sha === "string" &&
    event.pull_request.head.sha.trim().length > 0
      ? event.pull_request.head.sha.trim()
      : undefined;

  const repository =
    typeof event.repository?.full_name === "string" &&
    event.repository.full_name.trim().length > 0
      ? event.repository.full_name.trim()
      : undefined;

  return { prNumber, headSha, repository };
}

function parsePrNumberFromRef(ref: string | undefined): number | null {
  if (!ref) {
    return null;
  }
  const match = /^refs\/pull\/(\d+)\/(?:merge|head)$/.exec(ref.trim());
  if (!match) {
    return null;
  }
  const num = Number.parseInt(match[1], 10);
  return Number.isInteger(num) && num > 0 ? num : null;
}

export function readGateResultFile(filePath: string | undefined): GateResult {
  if (!filePath || filePath.trim().length === 0) {
    return {
      ok: false,
      code: "config_invalid",
      error: "Result file path was not provided",
    };
  }

  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, "utf8");
  } catch {
    return {
      ok: false,
      code: "config_invalid",
      error: "Could not read gate result file",
    };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      code: "config_invalid",
      error: "Gate result file is not valid JSON",
    };
  }

  const validated = GateResultSchema.safeParse(rawJson);
  if (!validated.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: "Gate result JSON has an invalid shape",
    };
  }

  return validated.data;
}

export async function runCommentScript(
  argv: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const token = env.GITHUB_TOKEN ?? "";
  try {
    const eventMeta = readEventMetadata(env.GITHUB_EVENT_PATH);
    const prNumber =
      eventMeta.prNumber ?? parsePrNumberFromRef(env.GITHUB_REF);
    if (prNumber === null) {
      process.stderr.write(
        "Codebase Brain: skipping PR comment (could not determine pull request number)\n",
      );
      return;
    }

    const repository = (env.GITHUB_REPOSITORY ?? eventMeta.repository ?? "").trim();
    if (repository.length === 0) {
      process.stderr.write(
        "Codebase Brain: skipping PR comment (GITHUB_REPOSITORY is not set)\n",
      );
      return;
    }

    if (token.length === 0) {
      process.stderr.write(
        "Codebase Brain: skipping PR comment (GITHUB_TOKEN is not set)\n",
      );
      return;
    }

    const result = readGateResultFile(argv[0]);
    const sha = eventMeta.headSha ?? env.GITHUB_SHA;
    const body = buildComment(result, { sha });

    const posted = await postComment({
      body,
      repository,
      prNumber,
      token,
      apiUrl: env.GITHUB_API_URL || DEFAULT_GITHUB_API_URL,
    });

    if (!posted.ok) {
      process.stderr.write(
        `Codebase Brain: could not post PR comment: ${redactToken(posted.error, token)}\n`,
      );
    }
  } catch (err: unknown) {
    const raw = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `Codebase Brain: could not post PR comment: ${redactToken(raw, token)}\n`,
    );
  }
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  try {
    const selfPath = fs.realpathSync(fileURLToPath(import.meta.url));
    const entryPath = fs.realpathSync(path.resolve(entry));
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    const entryPath = path.resolve(entry);
    return process.platform === "win32"
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  }
}

if (isMainModule()) {
  await runCommentScript();
}
