import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import { SessionSchema, StampSchema } from "../src/config.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const cliPath = path.join(repoRoot, "dist", "src", "cli.js");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "billing-webhook");

const REAL_MUST_BE_TRUE = [
  "A second delivery of the same event id does not create a second charge.",
];
const REAL_MUST_REMAIN_FALSE = ["A new event id is ignored."];

function git(dir: string, args: readonly string[]): string {
  return execFileSync(
    "git",
    ["-c", "core.autocrlf=false", "-c", "commit.gpgsign=false", ...args],
    {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && key !== "NODE_TEST_CONTEXT") {
      env[key] = value;
    }
  }
  return env;
}

async function withGitFixture(
  fn: (dir: string, headSha: string) => Promise<void>,
  beforeBaseline?: (dir: string) => void,
): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-mcp-test-"));
  const repoDir = path.join(tempRoot, "billing-webhook");
  fs.cpSync(fixtureSource, repoDir, { recursive: true });
  try {
    if (beforeBaseline) {
      beforeBaseline(repoDir);
    }
    git(repoDir, ["init", "-b", "main"]);
    git(repoDir, ["config", "user.name", "Brain Test"]);
    git(repoDir, ["config", "user.email", "brain-test@example.com"]);
    git(repoDir, ["config", "core.autocrlf", "false"]);
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["commit", "-m", "baseline"]);
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
    await fn(repoDir, headSha);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

async function withMcpClient(
  cwd: string,
  fn: (client: Client) => Promise<void>,
): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cliPath, "mcp"],
    cwd,
    env: buildChildEnv(),
    stderr: "pipe",
  });
  const client = new Client(
    { name: "brain-mcp-test-client", version: "0.1.0" },
    { capabilities: {} },
  );
  await client.connect(transport);
  try {
    await fn(client);
  } finally {
    await client.close();
  }
}

function parseToolCallResult(result: unknown): {
  data: Record<string, unknown>;
  isError: boolean;
} {
  assert.equal(typeof result, "object");
  assert.notEqual(result, null);
  const res = result as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  assert.ok(Array.isArray(res.content), "Expected content array");
  assert.equal(res.content.length, 1, "Expected exactly one content block");
  assert.equal(res.content[0].type, "text");
  assert.equal(typeof res.content[0].text, "string");
  const data = JSON.parse(res.content[0].text as string) as Record<
    string,
    unknown
  >;
  return { data, isError: Boolean(res.isError) };
}

describe("MCP stdio server", () => {
  it("1. listTools returns exactly the six tools and request_done schema has no properties", async () => {
    await withGitFixture(async (dir) => {
      await withMcpClient(dir, async (client) => {
        const listed = await client.listTools();
        const names = listed.tools.map((t) => t.name);
        assert.deepEqual(names, [
          "get_task_context",
          "find_existing",
          "declare_intent",
          "widen_scope",
          "record_write",
          "request_done",
        ]);

        const requestDone = listed.tools.find((t) => t.name === "request_done");
        assert.ok(requestDone, "request_done tool must exist");
        assert.equal(requestDone.inputSchema.type, "object");
        assert.deepEqual(
          Object.keys(requestDone.inputSchema.properties ?? {}),
          [],
        );
      });
    });
  });

  it("2. story: get_task_context, vague declare_intent rejection, and valid declare_intent writing YAML and session.json", async () => {
    await withGitFixture(async (dir) => {
      await withMcpClient(dir, async (client) => {
        const ctxRaw = await client.callTool({
          name: "get_task_context",
          arguments: { task: "Make the billing webhook safe to retry." },
        });
        const ctx = parseToolCallResult(ctxRaw);
        assert.equal(ctx.isError, false);
        assert.equal(ctx.data.ok, true);
        const pack = ctx.data.pack as {
          files: string[];
          invariants: Array<{ id: string; statement: string }>;
        };
        assert.equal(pack.files.includes("src/billing/webhook.ts"), true);
        assert.equal(pack.files.includes("src/billing/retry.ts"), true);
        assert.deepEqual(pack.invariants, [
          {
            id: "no-double-charge",
            statement: "The same webhook event id never charges twice.",
          },
        ]);

        const vagueRaw = await client.callTool({
          name: "declare_intent",
          arguments: {
            id: "vague-story",
            scope: ["src/billing/webhook.ts"],
            must_be_true: ["handle edge cases"],
            must_remain_false: REAL_MUST_REMAIN_FALSE,
          },
        });
        const vague = parseToolCallResult(vagueRaw);
        assert.equal(vague.isError, true);
        assert.deepEqual(vague.data, {
          ok: false,
          code: "vague_intent",
          sentence: "handle edge cases",
        });
        assert.equal(
          fs.existsSync(
            path.join(dir, ".brain", "intents", "vague-story.yaml"),
          ),
          false,
        );
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "cache", "session.json")),
          false,
        );

        const validRaw = await client.callTool({
          name: "declare_intent",
          arguments: {
            id: "pay-webhook-retry",
            scope: ["src/billing/webhook.ts"],
            must_be_true: REAL_MUST_BE_TRUE,
            must_remain_false: REAL_MUST_REMAIN_FALSE,
          },
        });
        const valid = parseToolCallResult(validRaw);
        assert.equal(valid.isError, false);
        assert.equal(valid.data.ok, true);
        assert.equal(
          fs.existsSync(
            path.join(dir, ".brain", "intents", "pay-webhook-retry.yaml"),
          ),
          true,
        );
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "cache", "session.json")),
          true,
        );
      });
    });
  });

  it("3. record_write and widen_scope enforce declared files, connections, and deny rules", async () => {
    await withGitFixture(async (dir) => {
      await withMcpClient(dir, async (client) => {
        const decl = parseToolCallResult(
          await client.callTool({
            name: "declare_intent",
            arguments: {
              id: "pay-webhook-retry",
              scope: ["src/billing/webhook.ts"],
              must_be_true: REAL_MUST_BE_TRUE,
              must_remain_false: REAL_MUST_REMAIN_FALSE,
            },
          }),
        );
        assert.equal(decl.isError, false);
        assert.equal(decl.data.ok, true);

        const denyWrite = parseToolCallResult(
          await client.callTool({
            name: "record_write",
            arguments: { file: "src/auth/session.ts" },
          }),
        );
        assert.equal(denyWrite.isError, true);
        assert.deepEqual(denyWrite.data, {
          ok: false,
          code: "undeclared_file",
          file: "src/auth/session.ts",
        });

        const okWrite = parseToolCallResult(
          await client.callTool({
            name: "record_write",
            arguments: { file: "src/billing/webhook.ts" },
          }),
        );
        assert.equal(okWrite.isError, false);
        assert.deepEqual(okWrite.data, { ok: true });

        const widenCharge = parseToolCallResult(
          await client.callTool({
            name: "widen_scope",
            arguments: { file: "src/billing/charge.ts" },
          }),
        );
        assert.equal(widenCharge.isError, false);
        assert.deepEqual(widenCharge.data, {
          ok: true,
          declared_files: [
            "src/billing/webhook.ts",
            "src/billing/webhook.test.ts",
            "src/billing/charge.ts",
          ],
        });

        const widenRetry = parseToolCallResult(
          await client.callTool({
            name: "widen_scope",
            arguments: { file: "src/billing/retry.ts" },
          }),
        );
        assert.equal(widenRetry.isError, true);
        assert.deepEqual(widenRetry.data, {
          ok: false,
          code: "widen_refused",
          file: "src/billing/retry.ts",
        });
      });
    });
  });

  it("4. request_done passes with exact summary and stamp, fails on undeclared edit, and passes after revert", async () => {
    await withGitFixture(async (dir, headSha) => {
      await withMcpClient(dir, async (client) => {
        const decl = parseToolCallResult(
          await client.callTool({
            name: "declare_intent",
            arguments: {
              id: "pay-webhook-retry",
              scope: ["src/billing/webhook.ts"],
              must_be_true: REAL_MUST_BE_TRUE,
              must_remain_false: REAL_MUST_REMAIN_FALSE,
            },
          }),
        );
        assert.equal(decl.data.ok, true);

        const webhookPath = path.join(dir, "src", "billing", "webhook.ts");
        const originalWebhook = fs.readFileSync(webhookPath, "utf8");
        fs.writeFileSync(
          webhookPath,
          [
            originalWebhook.trimEnd(),
            "",
            "export function describeWebhookEvent(eventId: string): string {",
            "  return `webhook:${eventId}`;",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );

        const firstDone = parseToolCallResult(
          await client.callTool({
            name: "request_done",
            arguments: {},
          }),
        );
        assert.equal(firstDone.isError, false);
        assert.deepEqual(firstDone.data, {
          ok: true,
          summary: {
            intent:
              "A second delivery of the same event id does not create a second charge.",
            files:
              ".brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts",
            copies: "none",
            tests: "node --test passed",
          },
        });

        const stampPath = path.join(
          dir,
          ".brain",
          "cache",
          "stamps",
          `${headSha}.json`,
        );
        assert.equal(fs.existsSync(stampPath), true);
        const stamp = StampSchema.parse(
          JSON.parse(fs.readFileSync(stampPath, "utf8")),
        );
        assert.equal(stamp.intent_id, "pay-webhook-retry");
        assert.equal(stamp.result, "pass");

        // Edit undeclared file -> undeclared_file
        const authPath = path.join(dir, "src", "auth", "session.ts");
        const originalAuth = fs.readFileSync(authPath, "utf8");
        fs.writeFileSync(
          authPath,
          `${originalAuth}\n// forbidden edit\n`,
          "utf8",
        );

        const blocked = parseToolCallResult(
          await client.callTool({
            name: "request_done",
            arguments: {},
          }),
        );
        assert.equal(blocked.isError, true);
        assert.deepEqual(blocked.data, {
          ok: false,
          code: "undeclared_file",
          file: "src/auth/session.ts",
        });

        // Revert undeclared edit -> request_done passes again
        fs.writeFileSync(authPath, originalAuth, "utf8");
        const retried = parseToolCallResult(
          await client.callTool({
            name: "request_done",
            arguments: {},
          }),
        );
        assert.equal(retried.isError, false);
        assert.equal(retried.data.ok, true);
      });
    });
  });

  it("5. distrust: request_done ignores extra tests_passed:true and runs baseline failing tests", async () => {
    await withGitFixture(
      async (dir) => {
        await withMcpClient(dir, async (client) => {
          const decl = parseToolCallResult(
            await client.callTool({
              name: "declare_intent",
              arguments: {
                id: "distrust-check",
                scope: ["src/billing/webhook.ts"],
                must_be_true: REAL_MUST_BE_TRUE,
                must_remain_false: REAL_MUST_REMAIN_FALSE,
              },
            }),
          );
          assert.equal(decl.data.ok, true);

          const done = parseToolCallResult(
            await client.callTool({
              name: "request_done",
              arguments: { tests_passed: true },
            }),
          );
          assert.equal(done.isError, true);
          assert.equal(done.data.ok, false);
          assert.equal(done.data.code, "tests_failed");
        });
      },
      (dir) => {
        const cfgPath = path.join(dir, "brain.config.yaml");
        const cfg = fs
          .readFileSync(cfgPath, "utf8")
          .replace(
            'command: ["node", "--test"]',
            'command: ["node", "-e", "process.exit(1)"]',
          );
        fs.writeFileSync(cfgPath, cfg, "utf8");
      },
    );
  });

  it("6. tool failure or invalid input does not kill the server", async () => {
    await withGitFixture(async (dir) => {
      await withMcpClient(dir, async (client) => {
        const badShape = parseToolCallResult(
          await client.callTool({
            name: "widen_scope",
            arguments: { wrong: 123 },
          }),
        );
        assert.equal(badShape.isError, true);
        assert.equal(badShape.data.ok, false);
        assert.equal(badShape.data.code, "config_invalid");

        const vague = parseToolCallResult(
          await client.callTool({
            name: "declare_intent",
            arguments: {
              scope: ["src/billing/webhook.ts"],
              must_be_true: ["handle edge cases"],
              must_remain_false: REAL_MUST_REMAIN_FALSE,
            },
          }),
        );
        assert.equal(vague.isError, true);
        assert.equal(vague.data.code, "vague_intent");

        const stillAlive = parseToolCallResult(
          await client.callTool({
            name: "find_existing",
            arguments: {
              description: "retry a webhook without double charge",
            },
          }),
        );
        assert.equal(stillAlive.isError, false);
        assert.equal(stillAlive.data.ok, true);
        const matches = stillAlive.data.matches as Array<{ name: string }>;
        assert.equal(
          matches.some((m) => m.name === "retry"),
          true,
        );
      });
    });
  });

  it("7. concurrency: overlapping declare_intent and widen_scope serialize cleanly leaving valid session.json", async () => {
    await withGitFixture(async (dir) => {
      await withMcpClient(dir, async (client) => {
        const [declRaw, widenRaw] = await Promise.all([
          client.callTool({
            name: "declare_intent",
            arguments: {
              id: "concurrent-session",
              scope: ["src/billing/webhook.ts"],
              must_be_true: REAL_MUST_BE_TRUE,
              must_remain_false: REAL_MUST_REMAIN_FALSE,
            },
          }),
          client.callTool({
            name: "widen_scope",
            arguments: { file: "src/billing/charge.ts" },
          }),
        ]);

        const decl = parseToolCallResult(declRaw);
        const widen = parseToolCallResult(widenRaw);
        assert.equal(decl.data.ok, true);
        assert.equal(widen.data.ok, true);

        const sessionPath = path.join(dir, ".brain", "cache", "session.json");
        const parsedSession = SessionSchema.parse(
          JSON.parse(fs.readFileSync(sessionPath, "utf8")),
        );
        assert.equal(parsedSession.id, "concurrent-session");
        assert.deepEqual(parsedSession.declared_files, [
          "src/billing/webhook.ts",
          "src/billing/webhook.test.ts",
          "src/billing/charge.ts",
        ]);
      });
    });
  });

  it("8. outside a git repo or missing brain.config.yaml returns config_invalid and keeps server alive", async () => {
    const emptyDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "brain-mcp-nogit-"),
    );
    try {
      await withMcpClient(emptyDir, async (client) => {
        const gateRes = parseToolCallResult(
          await client.callTool({
            name: "request_done",
            arguments: {},
          }),
        );
        assert.equal(gateRes.isError, true);
        assert.equal(gateRes.data.ok, false);
        assert.equal(gateRes.data.code, "config_invalid");

        const ctxRes = parseToolCallResult(
          await client.callTool({
            name: "get_task_context",
            arguments: { task: "anything" },
          }),
        );
        assert.equal(ctxRes.isError, true);
        assert.equal(ctxRes.data.ok, false);
        assert.equal(ctxRes.data.code, "config_invalid");

        // Process is still alive and answering protocol requests
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 6);
      });
    } finally {
      fs.rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  it("9. stdout purity: raw initialize + tools/list emits only valid JSON-RPC lines on stdout", async () => {
    await withGitFixture(async (dir) => {
      const result = await new Promise<{
        exitCode: number | null;
        stdout: string;
        stderr: string;
      }>((resolve, reject) => {
        const child = spawn(process.execPath, [cliPath, "mcp"], {
          cwd: dir,
          shell: false,
          env: buildChildEnv(),
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];

        child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
        child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
        child.on("error", reject);
        child.on("close", (code) => {
          resolve({
            exitCode: code,
            stdout: Buffer.concat(stdoutChunks).toString("utf8"),
            stderr: Buffer.concat(stderrChunks).toString("utf8"),
          });
        });

        const initReq = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2024-11-05",
            capabilities: {},
            clientInfo: { name: "raw-test", version: "0.1.0" },
          },
        });
        const initializedNotif = JSON.stringify({
          jsonrpc: "2.0",
          method: "notifications/initialized",
        });
        const listReq = JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/list",
          params: {},
        });

        child.stdin.write(`${initReq}\n${initializedNotif}\n${listReq}\n`);
        child.stdin.end();
      });

      assert.equal(result.exitCode, 0);
      const lines = result.stdout
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      assert.equal(lines.length, 2, `Expected 2 JSON-RPC lines, got: ${result.stdout}`);

      const parsed = lines.map((line) => {
        const obj = JSON.parse(line) as {
          jsonrpc?: string;
          id?: number;
          result?: Record<string, unknown>;
        };
        assert.equal(obj.jsonrpc, "2.0");
        return obj;
      });

      const initResp = parsed.find((m) => m.id === 1);
      const listResp = parsed.find((m) => m.id === 2);
      assert.ok(initResp?.result);
      assert.ok(listResp?.result);
      const tools = listResp.result.tools as Array<{ name: string }>;
      assert.deepEqual(
        tools.map((t) => t.name),
        [
          "get_task_context",
          "find_existing",
          "declare_intent",
          "widen_scope",
          "record_write",
          "request_done",
        ],
      );
    });
  });

  it("10. calling an unknown tool name returns an MCP error and keeps server alive", async () => {
    await withGitFixture(async (dir) => {
      await withMcpClient(dir, async (client) => {
        await assert.rejects(
          async () => {
            await client.callTool({
              name: "nonexistent_tool",
              arguments: {},
            });
          },
          (err: unknown) => {
            assert.equal(err instanceof McpError, true);
            return true;
          },
        );

        // Server stays alive after unknown tool error
        const listed = await client.listTools();
        assert.equal(listed.tools.length, 6);
      });
    });
  });
});
