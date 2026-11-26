import { buildIndex } from "../index/build.js";

export function runIndexCommand(repoRoot: string, args: readonly string[]): number {
  let rebuild = false;
  for (const arg of args) {
    if (arg === "--rebuild") {
      rebuild = true;
    } else {
      process.stderr.write("Usage: brain index [--rebuild]\n");
      return 2;
    }
  }

  const counts = buildIndex(repoRoot, { rebuild });
  process.stdout.write(`${JSON.stringify(counts)}\n`);
  return 0;
}
