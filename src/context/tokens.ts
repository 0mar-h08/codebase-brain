export const STOPWORDS: ReadonlySet<string> = new Set([
  // Articles
  "a",
  "an",
  "the",
  // Prepositions
  "about",
  "above",
  "across",
  "after",
  "against",
  "along",
  "among",
  "around",
  "at",
  "before",
  "behind",
  "below",
  "beneath",
  "beside",
  "between",
  "beyond",
  "by",
  "during",
  "except",
  "for",
  "from",
  "in",
  "into",
  "near",
  "of",
  "off",
  "on",
  "onto",
  "out",
  "over",
  "past",
  "since",
  "through",
  "throughout",
  "to",
  "toward",
  "towards",
  "under",
  "underneath",
  "until",
  "unto",
  "up",
  "upon",
  "with",
  "within",
  "without",
  // Conjunctions
  "and",
  "as",
  "because",
  "but",
  "either",
  "if",
  "neither",
  "nor",
  "once",
  "or",
  "so",
  "than",
  "that",
  "though",
  "unless",
  "when",
  "where",
  "whereas",
  "whether",
  "while",
  "yet",
  // Auxiliary and modal verbs
  "am",
  "are",
  "be",
  "been",
  "being",
  "can",
  "could",
  "did",
  "do",
  "does",
  "doing",
  "done",
  "had",
  "has",
  "have",
  "having",
  "is",
  "may",
  "might",
  "must",
  "shall",
  "should",
  "was",
  "were",
  "will",
  "would",
  // Generic verbs
  "make",
  "add",
  "fix",
  "update",
  "change",
  "create",
  "use",
  "get",
  "set",
]);

export const PATH_GENERIC_TOKENS: ReadonlySet<string> = new Set([
  "src",
  "lib",
  "index",
  "test",
  "tests",
  "spec",
  "ts",
  "tsx",
  "js",
]);

export function tokenize(text: string): string[] {
  const split = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);

  const result: string[] = [];
  const seen = new Set<string>();

  for (const token of split) {
    if (token.length < 3) {
      continue;
    }
    if (STOPWORDS.has(token)) {
      continue;
    }
    if (!seen.has(token)) {
      seen.add(token);
      result.push(token);
    }
  }

  return result;
}

export function pathTokens(filePath: string): string[] {
  return tokenize(filePath).filter((token) => !PATH_GENERIC_TOKENS.has(token));
}
