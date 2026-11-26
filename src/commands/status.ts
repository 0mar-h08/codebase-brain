import fs from "node:fs";
import path from "node:path";
import { SessionSchema, StampSchema } from "../config.js";
import { getGitDiff } from "../gate/git.js";

export interface StatusSessionInfo {
  id: string;
  intent_path: string;
}

export interface StatusOutput {
  clean: boolean;
  changed_files: string[];
  session: StatusSessionInfo | null;
  intent_in_diff: boolean;
  warnings: string[];
}

function isDirectIntentFile(filePath: string): boolean {
  if (!filePath.startsWith(".brain/intents/") || !filePath.endsWith(".yaml")) {
    return false;
  }
  const rest = filePath.slice(".brain/intents/".length);
  return rest.length > ".yaml".length && !rest.includes("/");
}

function hasValidStampForIntent(repoRoot: string, intentId: string): boolean {
  const stampsDir = path.join(repoRoot, ".brain", "cache", "stamps");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(stampsDir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    try {
      const raw = JSON.parse(
        fs.readFileSync(path.join(stampsDir, entry.name), "utf8"),
      );
      const parsed = StampSchema.safeParse(raw);
      if (parsed.success && parsed.data.intent_id === intentId) {
        return true;
      }
    } catch {
      continue;
    }
  }

  return false;
}

export async function runStatusCommand(
  repoRoot: string,
  args: readonly string[],
): Promise<number> {
  if (args.length > 0) {
    process.stderr.write("Usage: brain status\n");
    return 2;
  }

  const resolvedRoot = path.resolve(repoRoot);
  const gitResult = await getGitDiff(resolvedRoot);
  if (!gitResult.ok) {
    process.stderr.write(
      `error: ${gitResult.error.replace(/\r?\n/g, " ")}\n`,
    );
    return 2;
  }

  const changed_files = gitResult.changedFiles.map((f) => f.path);
  const clean = changed_files.length === 0;
  const warnings: string[] = [];

  let session: StatusSessionInfo | null = null;
  const sessionPath = path.join(resolvedRoot, ".brain", "cache", "session.json");
  if (fs.existsSync(sessionPath)) {
    try {
      const rawSession = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
      const parsed = SessionSchema.safeParse(rawSession);
      if (parsed.success) {
        session = {
          id: parsed.data.id,
          intent_path: parsed.data.intent_path,
        };
      } else {
        warnings.push("corrupt_session");
      }
    } catch {
      warnings.push("corrupt_session");
    }
  }

  const intent_in_diff =
    session !== null
      ? gitResult.changedFiles.some(
          (f) => f.status !== "deleted" && f.path === session.intent_path,
        )
      : gitResult.changedFiles.some(
          (f) => f.status !== "deleted" && isDirectIntentFile(f.path),
        );

  if (!clean && !intent_in_diff && session === null) {
    warnings.push("dirty_tree_no_intent");
  }

  if (session !== null && !hasValidStampForIntent(resolvedRoot, session.id)) {
    warnings.push("session_never_passed");
  }

  const output: StatusOutput = {
    clean,
    changed_files,
    session,
    intent_in_diff,
    warnings,
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
  return 0;
}
