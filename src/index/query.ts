import { DatabaseSync } from "node:sqlite";
import { normalizePath } from "../config.js";
import { getIndexPath } from "./build.js";

export type IndexSource = string | DatabaseSync;

export interface IndexedFunction {
  file: string;
  name: string;
  exported: boolean;
  start_line: number;
  norm_hash: string | null;
  tokens: string | null;
}

interface RawFunctionRow {
  file: string;
  name: string;
  exported: number;
  start_line: number;
  norm_hash: string | null;
  tokens: string | null;
}

function mapFunctionRow(row: RawFunctionRow): IndexedFunction {
  return {
    file: row.file,
    name: row.name,
    exported: Boolean(row.exported),
    start_line: row.start_line,
    norm_hash: row.norm_hash,
    tokens: row.tokens,
  };
}

function withDatabase<T>(
  source: IndexSource,
  fn: (db: DatabaseSync) => T,
): T {
  if (typeof source === "string") {
    const db = new DatabaseSync(getIndexPath(source), { readOnly: true });
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }
  return fn(source);
}

export function functionsInFile(
  source: IndexSource,
  file: string,
): IndexedFunction[] {
  const normalized = normalizePath(file);
  return withDatabase(source, (db) => {
    const rows = db
      .prepare(
        "SELECT file, name, exported, start_line, norm_hash, tokens FROM functions WHERE file = ? ORDER BY start_line ASC, name ASC, exported ASC",
      )
      .all(normalized) as unknown as RawFunctionRow[];
    return rows.map(mapFunctionRow);
  });
}

export function exportsOfFile(
  source: IndexSource,
  file: string,
): IndexedFunction[] {
  const normalized = normalizePath(file);
  return withDatabase(source, (db) => {
    const rows = db
      .prepare(
        "SELECT file, name, exported, start_line, norm_hash, tokens FROM functions WHERE file = ? AND exported = 1 ORDER BY start_line ASC, name ASC",
      )
      .all(normalized) as unknown as RawFunctionRow[];
    return rows.map(mapFunctionRow);
  });
}

export function importsOf(source: IndexSource, file: string): string[] {
  const normalized = normalizePath(file);
  return withDatabase(source, (db) => {
    const rows = db
      .prepare(
        "SELECT to_file FROM imports WHERE from_file = ? ORDER BY to_file ASC",
      )
      .all(normalized) as Array<{ to_file: string }>;
    return rows.map((row) => row.to_file);
  });
}

export function importersOf(source: IndexSource, file: string): string[] {
  const normalized = normalizePath(file);
  return withDatabase(source, (db) => {
    const rows = db
      .prepare(
        "SELECT from_file FROM imports WHERE to_file = ? ORDER BY from_file ASC",
      )
      .all(normalized) as Array<{ from_file: string }>;
    return rows.map((row) => row.from_file);
  });
}

export function neighbors(source: IndexSource, file: string): string[] {
  const normalized = normalizePath(file);
  return withDatabase(source, (db) => {
    const rows = db
      .prepare(
        `
        SELECT DISTINCT neighbor FROM (
          SELECT to_file AS neighbor FROM imports WHERE from_file = ?
          UNION
          SELECT from_file AS neighbor FROM imports WHERE to_file = ?
        )
        WHERE neighbor != ?
        ORDER BY neighbor ASC
        `,
      )
      .all(normalized, normalized, normalized) as Array<{ neighbor: string }>;
    return rows.map((row) => row.neighbor);
  });
}

export function allFunctions(source: IndexSource): IndexedFunction[] {
  return withDatabase(source, (db) => {
    const rows = db
      .prepare(
        "SELECT file, name, exported, start_line, norm_hash, tokens FROM functions ORDER BY file ASC, start_line ASC, name ASC, exported ASC",
      )
      .all() as unknown as RawFunctionRow[];
    return rows.map(mapFunctionRow);
  });
}
