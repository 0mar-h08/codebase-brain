import { normalizePath } from "../config.js";
import { matchesAnyGlob } from "../glob.js";
import { buildTokenMultiset, type TokenMultiset } from "./normalize.js";

export const MIN_DUPLICATE_TOKENS = 8;

export interface DuplicateFunctionInfo {
  file: string;
  name: string;
  hash: string;
  tokens: TokenMultiset;
}

export interface FindDuplicateOptions {
  blockAt: number;
  ignoreGlobs: readonly string[];
}

export interface DuplicateMatch {
  file: string;
  name: string;
  score: number;
  reason: "hash" | "overlap";
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function tokenizeNormalized(normalized: string): string[] {
  const trimmed = normalized.trim();
  if (trimmed.length === 0) {
    return [];
  }
  return trimmed.split(/\s+/);
}

export function multisetFromNormalized(normalized: string): TokenMultiset {
  return buildTokenMultiset(tokenizeNormalized(normalized));
}

export function multisetSize(multiset: TokenMultiset): number {
  let total = 0;
  for (const [, count] of Object.entries(multiset)) {
    total += count;
  }
  return total;
}

export function serializeTokens(multiset: TokenMultiset): string {
  const pairs = Object.entries(multiset).sort(([a], [b]) =>
    compareStrings(a, b),
  );
  return JSON.stringify(pairs);
}

export function deserializeTokens(json: string): TokenMultiset {
  const pairs = JSON.parse(json) as Array<[string, number]>;
  const sorted = [...pairs].sort(([a], [b]) => compareStrings(a, b));
  const multiset: TokenMultiset = {};
  for (const [token, count] of sorted) {
    Object.defineProperty(multiset, token, {
      value: count,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return multiset;
}

export function jaccard(a: TokenMultiset, b: TokenMultiset): number {
  const keys = new Set<string>([...Object.keys(a), ...Object.keys(b)]);
  let minSum = 0;
  let maxSum = 0;

  for (const key of keys) {
    const aCount = Object.prototype.hasOwnProperty.call(a, key) ? a[key] : 0;
    const bCount = Object.prototype.hasOwnProperty.call(b, key) ? b[key] : 0;
    minSum += Math.min(aCount, bCount);
    maxSum += Math.max(aCount, bCount);
  }

  if (maxSum === 0) {
    return 0;
  }
  return minSum / maxSum;
}

export function findDuplicate(
  candidate: DuplicateFunctionInfo,
  indexed: readonly DuplicateFunctionInfo[],
  options: FindDuplicateOptions,
): DuplicateMatch | null {
  const candidateFile = normalizePath(candidate.file);
  const ignoreGlobs = options.ignoreGlobs.map(normalizePath);

  if (matchesAnyGlob(candidateFile, ignoreGlobs)) {
    return null;
  }

  if (multisetSize(candidate.tokens) < MIN_DUPLICATE_TOKENS) {
    return null;
  }

  const eligible: Array<DuplicateFunctionInfo & { normalizedFile: string }> =
    [];
  for (const item of indexed) {
    const itemFile = normalizePath(item.file);
    if (itemFile === candidateFile) {
      continue;
    }
    if (matchesAnyGlob(itemFile, ignoreGlobs)) {
      continue;
    }
    if (multisetSize(item.tokens) < MIN_DUPLICATE_TOKENS) {
      continue;
    }
    eligible.push({ ...item, normalizedFile: itemFile });
  }

  const hashMatches = eligible.filter((item) => item.hash === candidate.hash);
  if (hashMatches.length > 0) {
    hashMatches.sort((a, b) => {
      const fileCmp = compareStrings(a.normalizedFile, b.normalizedFile);
      if (fileCmp !== 0) {
        return fileCmp;
      }
      return compareStrings(a.name, b.name);
    });
    const best = hashMatches[0];
    return {
      file: best.normalizedFile,
      name: best.name,
      score: 1,
      reason: "hash",
    };
  }

  let bestOverlap: DuplicateMatch | null = null;
  for (const item of eligible) {
    const score = jaccard(candidate.tokens, item.tokens);
    if (score < options.blockAt) {
      continue;
    }
    if (
      bestOverlap === null ||
      score > bestOverlap.score ||
      (score === bestOverlap.score &&
        (compareStrings(item.normalizedFile, bestOverlap.file) < 0 ||
          (item.normalizedFile === bestOverlap.file &&
            compareStrings(item.name, bestOverlap.name) < 0)))
    ) {
      bestOverlap = {
        file: item.normalizedFile,
        name: item.name,
        score,
        reason: "overlap",
      };
    }
  }

  return bestOverlap;
}
