import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type BrainConfig,
  formatZodError,
  loadConfig,
  normalizePath,
} from "../config.js";
import { matchesAnyGlob } from "../glob.js";
import { buildIndex, getIndexPath } from "../index/build.js";
import {
  allFunctions,
  exportsOfFile,
  importersOf,
  importsOf,
} from "../index/query.js";
import { loadInvariants, loadPatterns } from "../intent/load.js";
import { pathTokens, tokenize } from "./tokens.js";

export const MAX_PACK_FILES = 15;
export const MAX_EXISTING_MATCHES = 5;
export const EXISTING_FOUND_MESSAGE =
  "These already exist. Call one instead of writing a new function.";

export const TaskContextInputSchema = z.strictObject({
  task: z.string(),
  hints: z.array(z.string()).optional(),
});

export type TaskContextInput = z.input<typeof TaskContextInputSchema>;

export interface ExistingMatch {
  name: string;
  file: string;
  why: string;
}

export interface ContextInvariant {
  id: string;
  statement: string;
}

export interface ContextPattern {
  id: string;
  statement: string;
}

export interface ContextPack {
  files: string[];
  callees: string[];
  existing: ExistingMatch[];
  invariants: ContextInvariant[];
  patterns: ContextPattern[];
  do_not_touch: string[];
  test: { command: string[] };
}

export type TaskContextResult =
  | { ok: true; pack: ContextPack }
  | { ok: false; code: "no_context"; pack: ContextPack }
  | { ok: false; code: "config_invalid"; error: string };

export type FindExistingResult =
  | { ok: true; matches: ExistingMatch[]; message?: string }
  | { ok: false; code: "config_invalid"; error: string };

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isTestFile(filePath: string): boolean {
  return filePath.endsWith(".test.ts") || filePath.endsWith(".spec.ts");
}

function isAbsoluteRepoPath(raw: string, normalized: string): boolean {
  return (
    path.isAbsolute(raw) ||
    path.posix.isAbsolute(normalized) ||
    path.win32.isAbsolute(raw) ||
    /^[a-zA-Z]:/.test(normalized)
  );
}

function isExistingFile(absPath: string): boolean {
  try {
    return fs.statSync(absPath).isFile();
  } catch {
    return false;
  }
}

function validateHint(resolvedRoot: string, rawHint: string): string | null {
  const trimmed = rawHint.trim();
  if (trimmed.length === 0 || trimmed.includes("\0")) {
    return null;
  }
  const normalized = normalizePath(trimmed);
  if (normalized.length === 0 || normalized === ".") {
    return null;
  }
  if (isAbsoluteRepoPath(trimmed, normalized)) {
    return null;
  }
  if (trimmed.includes("..") || normalized.includes("..")) {
    return null;
  }
  const absPath = path.resolve(resolvedRoot, normalized);
  const relBack = normalizePath(path.relative(resolvedRoot, absPath));
  if (
    relBack.length === 0 ||
    relBack === ".." ||
    relBack.startsWith("../") ||
    !isExistingFile(absPath)
  ) {
    return null;
  }
  return normalized;
}

function listIndexedFiles(db: DatabaseSync): string[] {
  const rows = db
    .prepare("SELECT path FROM files ORDER BY path ASC")
    .all() as Array<{ path: string }>;
  return rows.map((row) => row.path);
}

function findExistingFromDb(
  db: DatabaseSync,
  config: BrainConfig,
  description: string,
): ExistingMatch[] {
  const descTokens = new Set(tokenize(description));
  if (descTokens.size === 0) {
    return [];
  }

  const scored: Array<{
    name: string;
    file: string;
    why: string;
    score: number;
  }> = [];

  for (const fn of allFunctions(db)) {
    if (!fn.exported) {
      continue;
    }
    if (matchesAnyGlob(fn.file, config.duplicate.ignore)) {
      continue;
    }

    const matchedNameTokens = tokenize(fn.name)
      .filter((t) => descTokens.has(t))
      .sort(compareStrings);
    if (matchedNameTokens.length === 0) {
      continue;
    }

    const matchedPathTokens = pathTokens(fn.file)
      .filter((t) => descTokens.has(t))
      .sort(compareStrings);

    const score = 2 * matchedNameTokens.length + matchedPathTokens.length;
    const why =
      matchedPathTokens.length > 0
        ? `name matches: ${matchedNameTokens.join(", ")}; path matches: ${matchedPathTokens.join(", ")}`
        : `name matches: ${matchedNameTokens.join(", ")}`;

    scored.push({
      name: fn.name,
      file: fn.file,
      why,
      score,
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const fileCmp = compareStrings(a.file, b.file);
    if (fileCmp !== 0) {
      return fileCmp;
    }
    return compareStrings(a.name, b.name);
  });

  return scored
    .slice(0, MAX_EXISTING_MATCHES)
    .map(({ name, file, why }) => ({ name, file, why }));
}

export function findExisting(
  repoRoot: string,
  description: string,
): FindExistingResult {
  if (typeof description !== "string") {
    return {
      ok: false,
      code: "config_invalid",
      error: "description must be a string",
    };
  }

  const resolvedRoot = path.resolve(repoRoot);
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

  const db = new DatabaseSync(getIndexPath(resolvedRoot), { readOnly: true });
  try {
    const matches = findExistingFromDb(db, config, description);
    if (matches.length > 0) {
      return {
        ok: true,
        matches,
        message: EXISTING_FOUND_MESSAGE,
      };
    }
    return {
      ok: true,
      matches: [],
    };
  } finally {
    db.close();
  }
}

export function getTaskContext(
  repoRoot: string,
  input: unknown,
): TaskContextResult {
  const parsedInput = TaskContextInputSchema.safeParse(input);
  if (!parsedInput.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: formatZodError(parsedInput.error),
    };
  }
  const { task, hints } = parsedInput.data;

  const resolvedRoot = path.resolve(repoRoot);
  const configResult = loadConfig(resolvedRoot);
  if (!configResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: configResult.error,
    };
  }
  const config = configResult.config;

  const invariantsResult = loadInvariants(resolvedRoot);
  if (!invariantsResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: `${invariantsResult.file}: ${invariantsResult.error}`,
    };
  }

  const patternsResult = loadPatterns(resolvedRoot);
  if (!patternsResult.ok) {
    return {
      ok: false,
      code: "config_invalid",
      error: `${patternsResult.file}: ${patternsResult.error}`,
    };
  }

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

  const validHintsSet = new Set<string>();
  if (hints !== undefined) {
    for (const rawHint of hints) {
      const valid = validateHint(resolvedRoot, rawHint);
      if (valid !== null) {
        validHintsSet.add(valid);
      }
    }
  }
  const hintSeeds = [...validHintsSet].sort(compareStrings);

  const db = new DatabaseSync(getIndexPath(resolvedRoot), { readOnly: true });
  try {
    let tokenSeeds: string[] = [];
    if (hintSeeds.length === 0) {
      const taskTokenSet = new Set(tokenize(task));
      if (taskTokenSet.size > 0) {
        const ranked: Array<{ file: string; shared: number }> = [];
        for (const indexedFile of listIndexedFiles(db)) {
          if (isTestFile(indexedFile)) {
            continue;
          }
          const fileTokenSet = new Set<string>(pathTokens(indexedFile));
          for (const fn of exportsOfFile(db, indexedFile)) {
            for (const tok of tokenize(fn.name)) {
              fileTokenSet.add(tok);
            }
          }
          let shared = 0;
          for (const tok of fileTokenSet) {
            if (taskTokenSet.has(tok)) {
              shared += 1;
            }
          }
          if (shared > 0) {
            ranked.push({ file: indexedFile, shared });
          }
        }
        ranked.sort((a, b) => {
          if (b.shared !== a.shared) {
            return b.shared - a.shared;
          }
          return compareStrings(a.file, b.file);
        });
        tokenSeeds = ranked.map((r) => r.file);
      }
    }

    const seeds = hintSeeds.length > 0 ? hintSeeds : tokenSeeds;
    if (seeds.length === 0) {
      return {
        ok: false,
        code: "no_context",
        pack: {
          files: [],
          callees: [],
          existing: [],
          invariants: [],
          patterns: [],
          do_not_touch: [...config.scope.deny],
          test: { command: [...config.test.command] },
        },
      };
    }

    const calleeSet = new Set<string>();
    const importerSet = new Set<string>();
    const fullNeighborhood = new Set<string>(seeds);

    for (const seed of seeds) {
      for (const target of importsOf(db, seed)) {
        calleeSet.add(target);
        fullNeighborhood.add(target);
      }
      for (const source of importersOf(db, seed)) {
        importerSet.add(source);
        fullNeighborhood.add(source);
      }
    }

    const sortedCallees = [...calleeSet].sort(compareStrings);
    const sortedImporters = [...importerSet].sort(compareStrings);

    const files: string[] = [];
    const callees: string[] = [];
    const chosen = new Set<string>();

    // Priority 1: hinted files -> files
    for (const f of hintSeeds) {
      if (chosen.size >= MAX_PACK_FILES) {
        break;
      }
      if (!chosen.has(f)) {
        chosen.add(f);
        files.push(f);
      }
    }

    // Priority 2: token-seeded files -> files (never test files)
    for (const f of tokenSeeds) {
      if (chosen.size >= MAX_PACK_FILES) {
        break;
      }
      if (!chosen.has(f) && !isTestFile(f)) {
        chosen.add(f);
        files.push(f);
      }
    }

    // Priority 3: callees (imported by seeds, not already in files) -> callees
    for (const f of sortedCallees) {
      if (chosen.size >= MAX_PACK_FILES) {
        break;
      }
      if (!chosen.has(f)) {
        chosen.add(f);
        callees.push(f);
      }
    }

    // Priority 4: importers -> files (never test files unless hinted)
    for (const f of sortedImporters) {
      if (chosen.size >= MAX_PACK_FILES) {
        break;
      }
      if (!chosen.has(f) && !isTestFile(f)) {
        chosen.add(f);
        files.push(f);
      }
    }

    const existing = findExistingFromDb(db, config, task);

    const fullNeighborhoodList = [...fullNeighborhood];
    const invariants: ContextInvariant[] = invariantsResult.items
      .filter((inv) =>
        fullNeighborhoodList.some((file) => matchesAnyGlob(file, inv.scope)),
      )
      .sort((a, b) => compareStrings(a.id, b.id))
      .map((inv) => ({ id: inv.id, statement: inv.statement }));

    const patterns: ContextPattern[] = patternsResult.items
      .filter((pat) =>
        pat.exemplars.some((exemplar) => fullNeighborhood.has(exemplar)),
      )
      .sort((a, b) => compareStrings(a.id, b.id))
      .map((pat) => ({ id: pat.id, statement: pat.statement }));

    return {
      ok: true,
      pack: {
        files,
        callees,
        existing,
        invariants,
        patterns,
        do_not_touch: [...config.scope.deny],
        test: { command: [...config.test.command] },
      },
    };
  } finally {
    db.close();
  }
}
