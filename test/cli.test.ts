import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { saveIntent } from "../src/intent/load.js";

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

async function withGitFixture(
  fn: (dir: string) => Promise<void>,
  beforeBaseline?: (dir: string) => void,
): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-cli-test-"));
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
    await fn(repoDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

interface CliRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runCli(cwd: string, args: readonly string[]): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    delete childEnv.NODE_TEST_CONTEXT;

    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd,
      shell: false,
      env: childEnv,
      stdio: ["ignore", "pipe", "pipe"],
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
  });
}

function writeRealIntent(dir: string, scope: string[]): void {
  const saved = saveIntent(dir, {
    id: "pay-webhook-retry",
    scope,
    must_be_true: REAL_MUST_BE_TRUE,
    must_remain_false: REAL_MUST_REMAIN_FALSE,
    linked_invariants: ["no-double-charge"],
    status: "active",
  });
  assert.equal(saved.ok, true);
}

function makeRetryNearCopyCode(): string {
  return [
    "export async function retryDuplicate<T>(",
    "  fn: () => Promise<T>,",
    "  limit = 5,",
    "): Promise<T> {",
    "  let err: unknown;",
    "  for (let i = 1; i <= limit; i += 1) {",
    "    try {",
    "      return await fn();",
    "    } catch (caught) {",
    "      err = caught;",
    "    }",
    "  }",
    "  void err;",
    "  throw err;",
    "}",
    "",
  ].join("\n");
}

describe("CLI commands", () => {
  it("1. check exits 0 with exact JSON summary on a passing diff", async () => {
    await withGitFixture(async (dir) => {
      fs.appendFileSync(
        path.join(dir, "src", "billing", "webhook.ts"),
        "\n// idempotent retry verified\n",
        "utf8",
      );
      writeRealIntent(dir, ["src/billing/webhook.ts"]);

      const res = await runCli(dir, ["check"]);
      assert.equal(res.exitCode, 0);
      assert.deepEqual(JSON.parse(res.stdout), {
        ok: true,
        summary: {
          intent:
            "A second delivery of the same event id does not create a second charge.",
          files: ".brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts",
          copies: "none",
          tests: "node --test passed",
        },
      });
      assert.match(res.stderr, /PASS/);
    });
  });

  it("2. check exits 1 with undeclared_file when src/auth/session.ts is edited", async () => {
    await withGitFixture(async (dir) => {
      writeRealIntent(dir, ["src/billing/webhook.ts"]);
      fs.appendFileSync(
        path.join(dir, "src", "auth", "session.ts"),
        "\n// unauthorized edit\n",
        "utf8",
      );

      const res = await runCli(dir, ["check"]);
      assert.equal(res.exitCode, 1);
      assert.deepEqual(JSON.parse(res.stdout), {
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      });
      assert.match(res.stderr, /FAIL undeclared_file src\/auth\/session\.ts/);
    });
  });

  it("3. check exits 2 with config_invalid in a folder that is not a git repo", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-nongit-"));
    try {
      const res = await runCli(tempDir, ["check"]);
      assert.equal(res.exitCode, 2);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      assert.equal(parsed.code, "config_invalid");
      assert.equal(typeof parsed.error, "string");
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("4. check exits 2 with config_invalid on an invalid baseline brain.config.yaml", async () => {
    await withGitFixture(
      async (dir) => {
        const res = await runCli(dir, ["check"]);
        assert.equal(res.exitCode, 2);
        const parsed = JSON.parse(res.stdout);
        assert.equal(parsed.ok, false);
        assert.equal(parsed.code, "config_invalid");
      },
      (dir) => {
        fs.writeFileSync(
          path.join(dir, "brain.config.yaml"),
          "language: python\n",
          "utf8",
        );
      },
    );
  });

  it("5. check --base main exits 1 with duplicate_of on a branch committing a near-copy of retry, and missing --base value exits 2", async () => {
    await withGitFixture(async (dir) => {
      git(dir, ["checkout", "-b", "feat-dupe"]);
      fs.writeFileSync(
        path.join(dir, "src", "billing", "retry2.ts"),
        makeRetryNearCopyCode(),
        "utf8",
      );
      writeRealIntent(dir, ["src/billing/retry2.ts", "src/billing/webhook.ts"]);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-m", "commit duplicate retry"]);

      const res = await runCli(dir, ["check", "--base", "main"]);
      assert.equal(res.exitCode, 1);
      assert.deepEqual(JSON.parse(res.stdout), {
        ok: false,
        code: "duplicate_of",
        file: "src/billing/retry2.ts",
        match: {
          file: "src/billing/retry.ts",
          name: "retry",
        },
      });

      const missingBase = await runCli(dir, ["check", "--base"]);
      assert.equal(missingBase.exitCode, 2);
      assert.equal(missingBase.stdout, "");
      assert.match(missingBase.stderr, /Usage:/);
    });
  });

  it("6. stdout purity: check and index emit exactly one JSON document and nothing else on stdout", async () => {
    await withGitFixture(async (dir) => {
      const idxRes = await runCli(dir, ["index"]);
      assert.equal(idxRes.exitCode, 0);
      assert.equal(idxRes.stdout.endsWith("\n"), true);
      const idxLines = idxRes.stdout.trimEnd().split("\n");
      assert.equal(idxLines.length, 1);
      assert.equal(idxLines[0], JSON.stringify(JSON.parse(idxRes.stdout)));

      fs.appendFileSync(
        path.join(dir, "src", "billing", "webhook.ts"),
        "\n// clean edit\n",
        "utf8",
      );
      writeRealIntent(dir, ["src/billing/webhook.ts"]);

      const checkRes = await runCli(dir, ["check"]);
      assert.equal(checkRes.exitCode, 0);
      assert.equal(checkRes.stdout.endsWith("\n"), true);
      const checkLines = checkRes.stdout.trimEnd().split("\n");
      assert.equal(checkLines.length, 1);
      assert.equal(
        checkLines[0],
        JSON.stringify(JSON.parse(checkRes.stdout)),
      );
    });
  });

  it("7. Acceptance 9: why prints attached intent and invariant for a file path, resolves symbols via index, and handles unattached files", async () => {
    await withGitFixture(async (dir) => {
      writeRealIntent(dir, ["src/billing/webhook.ts"]);

      const byPath = await runCli(dir, ["why", "src/billing/webhook.ts"]);
      assert.equal(byPath.exitCode, 0);
      assert.ok(
        byPath.stdout.includes(
          "The same webhook event id never charges twice.",
        ),
      );
      assert.ok(byPath.stdout.includes("pay-webhook-retry"));
      assert.ok(
        byPath.stdout.includes(
          "A second delivery of the same event id does not create a second charge.",
        ),
      );
      assert.ok(byPath.stdout.includes("A new event id is ignored."));
      assert.ok(byPath.stdout.includes("no-double-charge"));
      assert.ok(
        byPath.stdout.includes("node --test src/billing/webhook.test.ts"),
      );

      // Symbol lookup without pre-existing index builds the index and resolves retry -> src/billing/retry.ts
      const bySymbol = await runCli(dir, ["why", "retry"]);
      assert.equal(bySymbol.exitCode, 0);
      assert.ok(bySymbol.stdout.includes("src/billing/retry.ts"));
      assert.ok(
        bySymbol.stdout.includes(
          "The same webhook event id never charges twice.",
        ),
      );

      // Unattached file prints exact no-attachment message
      const unattached = await runCli(dir, ["why", "src/auth/session.ts"]);
      assert.equal(unattached.exitCode, 0);
      assert.equal(
        unattached.stdout.trim(),
        "No intent or invariant attached to src/auth/session.ts.",
      );

      // Missing argument is a usage error (exit 2)
      const missingArg = await runCli(dir, ["why"]);
      assert.equal(missingArg.exitCode, 2);
      assert.equal(missingArg.stdout, "");
      assert.match(missingArg.stderr, /Usage:/);
    });
  });

  it("8. status reports clean tree, dirty_tree_no_intent, session_never_passed, corrupt_session, and runs no test commands or writes", async () => {
    await withGitFixture(
      async (dir) => {
        // Clean tree
        const cleanRes = await runCli(dir, ["status"]);
        assert.equal(cleanRes.exitCode, 0);
        assert.deepEqual(JSON.parse(cleanRes.stdout), {
          clean: true,
          changed_files: [],
          session: null,
          intent_in_diff: false,
          warnings: [],
        });
        assert.equal(fs.existsSync(path.join(dir, "ran.txt")), false);
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "cache", "stamps")),
          false,
        );

        // Dirty tree with no intent
        fs.appendFileSync(
          path.join(dir, "src", "billing", "webhook.ts"),
          "\n// dirty\n",
          "utf8",
        );
        const dirtyRes = await runCli(dir, ["status"]);
        assert.equal(dirtyRes.exitCode, 0);
        assert.deepEqual(JSON.parse(dirtyRes.stdout), {
          clean: false,
          changed_files: ["src/billing/webhook.ts"],
          session: null,
          intent_in_diff: false,
          warnings: ["dirty_tree_no_intent"],
        });

        // Session with no stamp -> session_never_passed
        const sessionPath = path.join(dir, ".brain", "cache", "session.json");
        fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
        fs.writeFileSync(
          sessionPath,
          JSON.stringify({
            id: "pay-webhook-retry",
            declared_files: ["src/billing/webhook.ts"],
            intent_path: ".brain/intents/pay-webhook-retry.yaml",
            opened_at: "2026-11-26T00:00:00.000Z",
          }),
          "utf8",
        );
        const sessionRes = await runCli(dir, ["status"]);
        assert.equal(sessionRes.exitCode, 0);
        assert.deepEqual(JSON.parse(sessionRes.stdout), {
          clean: false,
          changed_files: ["src/billing/webhook.ts"],
          session: {
            id: "pay-webhook-retry",
            intent_path: ".brain/intents/pay-webhook-retry.yaml",
          },
          intent_in_diff: false,
          warnings: ["session_never_passed"],
        });

        // Corrupt session.json -> warning, not a crash
        fs.writeFileSync(sessionPath, "{not valid json", "utf8");
        const corruptRes = await runCli(dir, ["status"]);
        assert.equal(corruptRes.exitCode, 0);
        const corruptParsed = JSON.parse(corruptRes.stdout);
        assert.equal(corruptParsed.session, null);
        assert.ok(corruptParsed.warnings.includes("corrupt_session"));

        // Still never ran the test command and never created stamps
        assert.equal(fs.existsSync(path.join(dir, "ran.txt")), false);
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "cache", "stamps")),
          false,
        );
      },
      (dir) => {
        const cfgPath = path.join(dir, "brain.config.yaml");
        const cfg = fs
          .readFileSync(cfgPath, "utf8")
          .replace(
            'command: ["node", "--test"]',
            'command: ["node", "-e", "require(\'fs\').writeFileSync(\'ran.txt\',\'x\')"]',
          );
        fs.writeFileSync(cfgPath, cfg, "utf8");
      },
    );
  });

  it("9. index reports counts on first run, 0 re-indexed on second run, and all indexed on --rebuild", async () => {
    await withGitFixture(async (dir) => {
      const first = await runCli(dir, ["index"]);
      assert.equal(first.exitCode, 0);
      assert.deepEqual(JSON.parse(first.stdout), {
        indexed: 5,
        skipped: 0,
        removed: 0,
      });

      const second = await runCli(dir, ["index"]);
      assert.equal(second.exitCode, 0);
      assert.deepEqual(JSON.parse(second.stdout), {
        indexed: 0,
        skipped: 5,
        removed: 0,
      });

      const rebuild = await runCli(dir, ["index", "--rebuild"]);
      assert.equal(rebuild.exitCode, 0);
      assert.deepEqual(JSON.parse(rebuild.stdout), {
        indexed: 5,
        skipped: 0,
        removed: 0,
      });
    });
  });

  it("10. unknown command, no command, and mcp with extra args exit 2 with usage on stderr and nothing on stdout", async () => {
    await withGitFixture(async (dir) => {
      for (const argv of [[], ["not-a-command"]]) {
        const res = await runCli(dir, argv);
        assert.equal(res.exitCode, 2);
        assert.equal(res.stdout, "");
        assert.match(res.stderr, /Usage: brain <command>/);
        assert.match(res.stderr, /brain mcp/);
      }

      const badMcp = await runCli(dir, ["mcp", "--unexpected"]);
      assert.equal(badMcp.exitCode, 2);
      assert.equal(badMcp.stdout, "");
      assert.match(badMcp.stderr, /Usage: brain mcp/);
    });
  });
});
