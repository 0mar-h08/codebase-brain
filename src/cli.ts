#!/usr/bin/env node
import { runCheckCommand } from "./commands/check.js";
import { runIndexCommand } from "./commands/index.js";
import { runMcpCommand } from "./commands/mcp.js";
import { runStatusCommand } from "./commands/status.js";
import { runWhyCommand } from "./commands/why.js";

const USAGE = [
  "Usage: brain <command> [options]",
  "  brain index [--rebuild]",
  "  brain check [--base <ref>]",
  "  brain status",
  "  brain why <file-or-symbol>",
  "  brain mcp",
].join("\n");

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  const rest = argv.slice(1);
  const cwd = process.cwd();

  if (!subcommand) {
    process.stderr.write(`${USAGE}\n`);
    process.exitCode = 2;
    return;
  }

  switch (subcommand) {
    case "index":
      process.exitCode = runIndexCommand(cwd, rest);
      return;
    case "check":
      process.exitCode = await runCheckCommand(cwd, rest);
      return;
    case "status":
      process.exitCode = await runStatusCommand(cwd, rest);
      return;
    case "why":
      process.exitCode = runWhyCommand(cwd, rest);
      return;
    case "mcp":
      process.exitCode = await runMcpCommand(cwd, rest);
      return;
    default:
      process.stderr.write(`Unknown command: ${subcommand}\n${USAGE}\n`);
      process.exitCode = 2;
      return;
  }
}

try {
  await main();
} catch (err: unknown) {
  const message =
    err instanceof Error ? err.message : String(err);
  process.stderr.write(`error: ${message.replace(/\r?\n/g, " ")}\n`);
  process.exitCode = 2;
}
