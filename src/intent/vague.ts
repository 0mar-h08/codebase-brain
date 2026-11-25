import fs from "node:fs";
import path from "node:path";
import ts from "typescript";
import { normalizePath } from "../config.js";

export const MIN_WORD_COUNT = 6;

export const BANNED_PHRASES: readonly string[] = [
  "handle edge cases",
  "handles edge cases",
  "improve the code",
  "fix the bug",
  "make it work",
  "clean up",
  "refactor",
  "add error handling",
  "make it better",
];

const BANNED_PHRASE_SET = new Set<string>(BANNED_PHRASES);

export type VagueCheckResult =
  | { ok: true }
  | { ok: false; code: "vague_intent"; sentence: string };

function countWords(sentence: string): number {
  const trimmed = sentence.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed
    .split(/\s+/)
    .filter((piece) => /[a-zA-Z0-9]/.test(piece)).length;
}

function normalizeForBannedCheck(sentence: string): string {
  return sentence.trim().toLowerCase().replace(/[.!?]+$/, "").trim();
}

function splitIdentifier(identifier: string): string[] {
  return identifier
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .split(/_+/)
    .map((part) => part.toLowerCase())
    .filter((part) => part.length >= 3);
}

function collectAnchorsFromScope(
  repoRoot: string,
  scopeFiles: readonly string[],
): Set<string> {
  const resolvedRoot = path.resolve(repoRoot);
  const anchors = new Set<string>();

  for (const scopeFile of scopeFiles) {
    const normalized = normalizePath(scopeFile);
    if (normalized.length === 0) {
      continue;
    }
    const absPath = path.resolve(resolvedRoot, normalized);
    let text: string;
    try {
      text = fs.readFileSync(absPath, "utf8");
    } catch {
      continue;
    }

    const sourceFile = ts.createSourceFile(
      absPath,
      text,
      ts.ScriptTarget.Latest,
      false,
    );

    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        const raw = node.text;
        if (raw.length >= 3) {
          anchors.add(raw.toLowerCase());
        }
        for (const piece of splitIdentifier(raw)) {
          anchors.add(piece);
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  return anchors;
}

function hasNumber(sentence: string): boolean {
  return /\b\d+/.test(sentence);
}

function hasQuotedLiteral(sentence: string): boolean {
  if (/"[^"\r\n]*\S[^"\r\n]*"/.test(sentence)) {
    return true;
  }
  if (/(?:^|[^\w])'[^'\r\n]*\S[^'\r\n]*'(?=$|[^\w])/.test(sentence)) {
    return true;
  }
  return false;
}

function extractSentenceWords(sentence: string): string[] {
  const matches = sentence.toLowerCase().match(/[a-z0-9_]+/g);
  if (!matches) {
    return [];
  }
  const words: string[] = [];
  for (const token of matches) {
    words.push(token);
    if (token.includes("_")) {
      for (const piece of token.split(/_+/)) {
        if (piece.length > 0) {
          words.push(piece);
        }
      }
    }
  }
  return words;
}

function hasConcreteAnchor(sentence: string, anchors: Set<string>): boolean {
  if (hasNumber(sentence) || hasQuotedLiteral(sentence)) {
    return true;
  }
  for (const word of extractSentenceWords(sentence)) {
    if (anchors.has(word)) {
      return true;
    }
  }
  return false;
}

export function checkIntentSentences(
  repoRoot: string,
  scopeFiles: readonly string[],
  sentences: readonly string[],
): VagueCheckResult {
  const anchors = collectAnchorsFromScope(repoRoot, scopeFiles);

  for (const sentence of sentences) {
    if (countWords(sentence) < MIN_WORD_COUNT) {
      return { ok: false, code: "vague_intent", sentence };
    }

    if (BANNED_PHRASE_SET.has(normalizeForBannedCheck(sentence))) {
      return { ok: false, code: "vague_intent", sentence };
    }

    if (!hasConcreteAnchor(sentence, anchors)) {
      return { ok: false, code: "vague_intent", sentence };
    }
  }

  return { ok: true };
}
