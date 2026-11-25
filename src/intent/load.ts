import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import type { z } from "zod";
import {
  formatZodError,
  IdSchema,
  type Intent,
  IntentSchema,
  type Invariant,
  InvariantSchema,
  normalizePath,
  type Pattern,
  PatternSchema,
} from "../config.js";

export type LoadCollectionResult<T> =
  | { ok: true; items: T[] }
  | { ok: false; file: string; error: string };

export type SaveIntentResult =
  | { ok: true; path: string; intent: Intent }
  | { ok: false; error: string };

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function loadYamlCollection<T extends { id: string }>(
  repoRoot: string,
  subdir: "intents" | "invariants" | "patterns",
  schema: z.ZodType<T>,
): LoadCollectionResult<T> {
  const resolvedRoot = path.resolve(repoRoot);
  const relDir = `.brain/${subdir}`;
  const absDir = path.join(resolvedRoot, ".brain", subdir);

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: string }).code
        : undefined;
    if (code === "ENOENT") {
      return { ok: true, items: [] };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      file: relDir,
      error: `Could not read ${relDir}: ${message}`,
    };
  }

  const yamlNames = entries
    .filter((entry) => entry.isFile() && entry.name.endsWith(".yaml"))
    .map((entry) => entry.name)
    .sort(compareStrings);

  const items: T[] = [];

  for (const fileName of yamlNames) {
    const relFile = normalizePath(`${relDir}/${fileName}`);
    const absFile = path.join(absDir, fileName);

    let yamlText: string;
    try {
      yamlText = fs.readFileSync(absFile, "utf8");
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        file: relFile,
        error: `Could not read ${relFile}: ${message}`,
      };
    }

    let raw: unknown;
    try {
      raw = parseYaml(yamlText);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        file: relFile,
        error: `Invalid YAML: ${message}`,
      };
    }

    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        file: relFile,
        error: formatZodError(parsed.error),
      };
    }

    const expectedId = fileName.slice(0, -".yaml".length);
    if (parsed.data.id !== expectedId) {
      return {
        ok: false,
        file: relFile,
        error: `id "${parsed.data.id}" does not match filename "${fileName}"`,
      };
    }

    items.push(parsed.data);
  }

  return { ok: true, items };
}

export function loadIntents(repoRoot: string): LoadCollectionResult<Intent> {
  return loadYamlCollection(repoRoot, "intents", IntentSchema);
}

export function loadInvariants(
  repoRoot: string,
): LoadCollectionResult<Invariant> {
  return loadYamlCollection(repoRoot, "invariants", InvariantSchema);
}

export function loadPatterns(repoRoot: string): LoadCollectionResult<Pattern> {
  return loadYamlCollection(repoRoot, "patterns", PatternSchema);
}

export function saveIntent(
  repoRoot: string,
  intent: unknown,
): SaveIntentResult {
  const rawId =
    typeof intent === "object" && intent !== null && "id" in intent
      ? (intent as { id: unknown }).id
      : undefined;
  const idCheck = IdSchema.safeParse(rawId);
  if (!idCheck.success) {
    return {
      ok: false,
      error: `Invalid intent id: ${formatZodError(idCheck.error)}`,
    };
  }

  const parsed = IntentSchema.safeParse(intent);
  if (!parsed.success) {
    return {
      ok: false,
      error: formatZodError(parsed.error),
    };
  }

  const relPath = normalizePath(`.brain/intents/${parsed.data.id}.yaml`);
  const absPath = path.join(
    path.resolve(repoRoot),
    ".brain",
    "intents",
    `${parsed.data.id}.yaml`,
  );

  fs.mkdirSync(path.dirname(absPath), { recursive: true });
  fs.writeFileSync(absPath, stringifyYaml(parsed.data), "utf8");

  return {
    ok: true,
    path: relPath,
    intent: parsed.data,
  };
}
