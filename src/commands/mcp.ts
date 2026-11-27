import { startMcpServer } from "../mcp.js";

export async function runMcpCommand(
  repoRoot: string,
  args: readonly string[],
): Promise<number> {
  if (args.length > 0) {
    process.stderr.write("Usage: brain mcp\n");
    return 2;
  }

  await startMcpServer(repoRoot);
  return 0;
}
