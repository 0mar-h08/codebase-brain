import fs from "node:fs";

export const CI_ENV_VARS = [
  "GITHUB_API_URL",
  "GITHUB_BASE_REF",
  "GITHUB_EVENT_PATH",
  "GITHUB_REF",
  "GITHUB_REPOSITORY",
  "GITHUB_SHA",
  "GITHUB_TOKEN",
] as const;

const CHILD_EXCLUDED_ENV_VARS = new Set<string>([
  ...CI_ENV_VARS,
  "NODE_TEST_CONTEXT",
]);

export function clearCiEnv(): void {
  for (const key of CI_ENV_VARS) {
    delete process.env[key];
  }
}

export function childEnv(
  extra?: Record<string, string | undefined>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) {
      continue;
    }
    const normalized = process.platform === "win32" ? key.toUpperCase() : key;
    if (!CHILD_EXCLUDED_ENV_VARS.has(normalized)) {
      env[key] = value;
    }
  }
  if (extra !== undefined) {
    for (const [key, value] of Object.entries(extra)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }
  return env;
}

function countMatches(
  text: string,
  from: string | RegExp,
  filePath: string,
): number {
  if (typeof from === "string") {
    if (from.length === 0) {
      throw new Error(`replaceInFile(${filePath}): 'from' must not be empty`);
    }
    let count = 0;
    let index = text.indexOf(from);
    while (index !== -1) {
      count += 1;
      index = text.indexOf(from, index + from.length);
    }
    return count;
  }

  const flags = from.flags.includes("g") ? from.flags : `${from.flags}g`;
  const counter = new RegExp(from.source, flags);
  let count = 0;
  for (const match of text.matchAll(counter)) {
    if (match[0].length === 0) {
      throw new Error(
        `replaceInFile(${filePath}): pattern ${String(from)} matched empty string`,
      );
    }
    count += 1;
  }
  return count;
}

export function replaceInFile(
  filePath: string,
  from: string | RegExp,
  to: string,
): void {
  const original = fs.readFileSync(filePath, "utf8");
  const count = countMatches(original, from, filePath);
  if (count !== 1) {
    const label = typeof from === "string" ? JSON.stringify(from) : String(from);
    throw new Error(
      `replaceInFile(${filePath}): expected exactly 1 match for ${label}, found ${count}`,
    );
  }

  const updated =
    typeof from === "string"
      ? original.replace(from, () => to)
      : original.replace(
          new RegExp(from.source, from.flags.replace(/g/g, "")),
          to,
        );

  if (updated === original) {
    throw new Error(
      `replaceInFile(${filePath}): replacement did not change file content`,
    );
  }

  fs.writeFileSync(filePath, updated, "utf8");

  const reread = fs.readFileSync(filePath, "utf8");
  if (reread === original) {
    throw new Error(
      `replaceInFile(${filePath}): file content on disk did not change`,
    );
  }
}
