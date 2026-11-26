import fs from "node:fs";
import path from "node:path";
import { type Intent, type Invariant, normalizePath } from "../config.js";
import { matchesAnyGlob } from "../glob.js";
import { buildIndex, getIndexPath } from "../index/build.js";
import { allFunctions } from "../index/query.js";
import { loadIntents, loadInvariants } from "../intent/load.js";

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function looksLikePath(repoRoot: string, rawArg: string): boolean {
  const normalized = normalizePath(rawArg);
  if (normalized.length > 0) {
    try {
      if (fs.statSync(path.resolve(repoRoot, normalized)).isFile()) {
        return true;
      }
    } catch {
      // Fall through to lexical path heuristics
    }
  }
  if (rawArg.includes("/") || rawArg.includes("\\")) {
    return true;
  }
  return /\.(?:[cm]?tsx?|[cm]?jsx?|json|ya?ml|md)$/i.test(rawArg);
}

function resolveTargetFiles(repoRoot: string, rawArg: string): string[] {
  if (looksLikePath(repoRoot, rawArg)) {
    return [normalizePath(rawArg)];
  }

  const indexPath = getIndexPath(repoRoot);
  if (!fs.existsSync(indexPath)) {
    buildIndex(repoRoot);
  }

  const functions = allFunctions(repoRoot);
  const exactMatches = functions.filter((fn) => fn.name === rawArg);
  const matched =
    exactMatches.length > 0
      ? exactMatches
      : rawArg.includes(".")
        ? []
        : functions.filter((fn) => fn.name.endsWith(`.${rawArg}`));

  const files = new Set<string>();
  for (const fn of matched) {
    files.add(fn.file);
  }
  return [...files].sort(compareStrings);
}

function formatFileSection(
  file: string,
  intents: readonly Intent[],
  invariants: readonly Invariant[],
): string {
  const lines: string[] = [`File: ${file}`];

  if (intents.length > 0) {
    lines.push("Intents:");
    for (const intent of intents) {
      lines.push(`  - ${intent.id}`);
      lines.push("    must_be_true:");
      for (const s of intent.must_be_true) {
        lines.push(`      - ${s}`);
      }
      lines.push("    must_remain_false:");
      for (const s of intent.must_remain_false) {
        lines.push(`      - ${s}`);
      }
    }
  }

  if (invariants.length > 0) {
    lines.push("Invariants:");
    for (const inv of invariants) {
      lines.push(`  - ${inv.id}: ${inv.statement}`);
      lines.push(`    test: ${inv.test.command.join(" ")}`);
    }
  }

  return lines.join("\n");
}

export function runWhyCommand(
  repoRoot: string,
  args: readonly string[],
): number {
  if (args.length !== 1 || args[0].trim().length === 0 || args[0].startsWith("-")) {
    process.stderr.write("Usage: brain why <file-or-symbol>\n");
    return 2;
  }

  const resolvedRoot = path.resolve(repoRoot);
  const rawArg = args[0].trim();

  const targetFiles = resolveTargetFiles(resolvedRoot, rawArg);
  if (targetFiles.length === 0) {
    process.stdout.write(`No intent or invariant attached to ${rawArg}.\n`);
    return 0;
  }

  const intentsRes = loadIntents(resolvedRoot);
  if (!intentsRes.ok) {
    process.stderr.write(
      `error: ${intentsRes.file}: ${intentsRes.error.replace(/\r?\n/g, " ")}\n`,
    );
    return 2;
  }

  const invariantsRes = loadInvariants(resolvedRoot);
  if (!invariantsRes.ok) {
    process.stderr.write(
      `error: ${invariantsRes.file}: ${invariantsRes.error.replace(/\r?\n/g, " ")}\n`,
    );
    return 2;
  }

  const invariantById = new Map<string, Invariant>();
  for (const inv of invariantsRes.items) {
    invariantById.set(inv.id, inv);
  }

  const sections: string[] = [];

  for (const file of targetFiles) {
    const fileIntents = intentsRes.items
      .filter(
        (intent) => intent.status === "active" && intent.scope.includes(file),
      )
      .sort((a, b) => compareStrings(a.id, b.id));

    const attachedInvariants = new Map<string, Invariant>();
    for (const inv of invariantsRes.items) {
      if (matchesAnyGlob(file, inv.scope)) {
        attachedInvariants.set(inv.id, inv);
      }
    }
    for (const intent of fileIntents) {
      for (const linkedId of intent.linked_invariants) {
        const linked = invariantById.get(linkedId);
        if (linked) {
          attachedInvariants.set(linked.id, linked);
        }
      }
    }

    const fileInvariants = [...attachedInvariants.values()].sort((a, b) =>
      compareStrings(a.id, b.id),
    );

    if (fileIntents.length > 0 || fileInvariants.length > 0) {
      sections.push(formatFileSection(file, fileIntents, fileInvariants));
    }
  }

  if (sections.length === 0) {
    process.stdout.write(`No intent or invariant attached to ${rawArg}.\n`);
    return 0;
  }

  process.stdout.write(`${sections.join("\n\n")}\n`);
  return 0;
}
