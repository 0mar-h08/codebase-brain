import { type GateResult, runGate } from "../gate/run.js";

function formatHumanSummary(result: GateResult): string {
  if (result.ok) {
    return "PASS";
  }

  switch (result.code) {
    case "undeclared_file":
      return `FAIL undeclared_file ${result.file}`;
    case "duplicate_of":
      return `FAIL duplicate_of ${result.file} (${result.match.file}:${result.match.name})`;
    case "vague_intent":
      return `FAIL vague_intent ${result.sentence.replace(/\r?\n/g, " ")}`;
    case "invariant_failed":
      return `FAIL invariant_failed ${result.id}`;
    case "tests_failed":
      return "FAIL tests_failed";
    case "tests_not_run":
      return `FAIL tests_not_run ${result.command.join(" ")}`;
    case "intent_missing":
      return "FAIL intent_missing";
    case "config_invalid":
      return `FAIL config_invalid ${result.error.replace(/\r?\n/g, " ")}`;
  }
}

export async function runCheckCommand(
  repoRoot: string,
  args: readonly string[],
): Promise<number> {
  let base: string | undefined;

  if (args.length === 0) {
    base = undefined;
  } else if (args.length === 2 && args[0] === "--base") {
    base = args[1];
  } else {
    process.stderr.write("Usage: brain check [--base <ref>]\n");
    return 2;
  }

  const result = await runGate(
    repoRoot,
    base !== undefined ? { base } : undefined,
  );
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.stderr.write(`${formatHumanSummary(result)}\n`);

  if (result.ok) {
    return 0;
  }
  return result.code === "config_invalid" ? 2 : 1;
}
