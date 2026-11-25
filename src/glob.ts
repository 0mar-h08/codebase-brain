function escapeRegexChar(ch: string): string {
  return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  let regex = "^";
  let i = 0;

  while (i < pattern.length) {
    if (pattern.slice(i, i + 3) === "**/") {
      regex += "(?:.+/)?";
      i += 3;
    } else if (pattern.slice(i, i + 2) === "**") {
      regex += ".*";
      i += 2;
    } else if (pattern[i] === "*") {
      regex += "[^/]*";
      i += 1;
    } else if (pattern[i] === "?") {
      regex += "[^/]";
      i += 1;
    } else {
      regex += escapeRegexChar(pattern[i]);
      i += 1;
    }
  }

  regex += "$";
  return new RegExp(regex);
}

export function matchesGlob(filePath: string, pattern: string): boolean {
  return globToRegExp(pattern).test(filePath);
}

export function matchesAnyGlob(
  filePath: string,
  patterns: readonly string[],
): boolean {
  for (const pattern of patterns) {
    if (matchesGlob(filePath, pattern)) {
      return true;
    }
  }
  return false;
}
