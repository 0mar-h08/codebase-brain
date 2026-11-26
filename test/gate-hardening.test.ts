import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { runGate } from "../src/gate/run.js";
import { runTestCommand } from "../src/gate/tests.js";
import { saveIntent } from "../src/intent/load.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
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
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "brain-gate-harden-test-"),
  );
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

describe("gate hardening", () => {
  it("1a. exports tracked *.json so tsconfig extends tsconfig.base.json still flags a copy of retry (and uses working-tree brain.config.yaml)", async () => {
    await withGitFixture(
      async (dir) => {
        fs.writeFileSync(
          path.join(dir, "src", "billing", "retry2.ts"),
          makeRetryNearCopyCode(),
          "utf8",
        );
        writeRealIntent(dir, [
          "src/billing/retry2.ts",
          "src/billing/webhook.ts",
        ]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: false,
          code: "duplicate_of",
          file: "src/billing/retry2.ts",
          match: {
            file: "src/billing/retry.ts",
            name: "retry",
          },
        });
      },
      (dir) => {
        const origTsconfig = fs.readFileSync(
          path.join(dir, "tsconfig.json"),
          "utf8",
        );
        fs.writeFileSync(
          path.join(dir, "tsconfig.base.json"),
          origTsconfig,
          "utf8",
        );
        fs.writeFileSync(
          path.join(dir, "tsconfig.json"),
          `${JSON.stringify({ extends: "./tsconfig.base.json" }, null, 2)}\n`,
          "utf8",
        );
      },
    );

    // Baseline without brain.config.yaml still indexes using working-tree brain.config.yaml
    let savedConfigText = "";
    await withGitFixture(
      async (dir) => {
        fs.writeFileSync(
          path.join(dir, "brain.config.yaml"),
          savedConfigText,
          "utf8",
        );
        fs.writeFileSync(
          path.join(dir, "src", "billing", "retry2.ts"),
          makeRetryNearCopyCode(),
          "utf8",
        );
        writeRealIntent(dir, [
          "brain.config.yaml",
          "src/billing/retry2.ts",
          "src/billing/webhook.ts",
        ]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: false,
          code: "duplicate_of",
          file: "src/billing/retry2.ts",
          match: {
            file: "src/billing/retry.ts",
            name: "retry",
          },
        });
      },
      (dir) => {
        const cfgPath = path.join(dir, "brain.config.yaml");
        savedConfigText = fs.readFileSync(cfgPath, "utf8");
        fs.rmSync(cfgPath);
      },
    );
  });

  it("1b. fails closed with config_invalid when baseline has no tsconfig and working tree has candidate functions", async () => {
    await withGitFixture(
      async (dir) => {
        fs.writeFileSync(
          path.join(dir, "src", "billing", "retry2.ts"),
          makeRetryNearCopyCode(),
          "utf8",
        );
        writeRealIntent(dir, [
          "src/billing/retry2.ts",
          "src/billing/webhook.ts",
        ]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.equal(result.code, "config_invalid");
          if (result.code === "config_invalid") {
            assert.match(result.error, /tsconfig/);
          }
        }
      },
      (dir) => {
        fs.rmSync(path.join(dir, "tsconfig.json"));
      },
    );
  });

  it("2. flags a near-copy of retry in a .tsx file and indexes baseline .tsx files", async () => {
    await withGitFixture(async (dir) => {
      fs.writeFileSync(
        path.join(dir, "src", "billing", "retry2.tsx"),
        makeRetryNearCopyCode(),
        "utf8",
      );
      writeRealIntent(dir, [
        "src/billing/retry2.tsx",
        "src/billing/webhook.ts",
      ]);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "duplicate_of",
        file: "src/billing/retry2.tsx",
        match: {
          file: "src/billing/retry.ts",
          name: "retry",
        },
      });
    });

    await withGitFixture(
      async (dir) => {
        fs.writeFileSync(
          path.join(dir, "src", "billing", "copy.ts"),
          [
            "export function duplicateFormat(a: number, b: number): string {",
            "  const total = a + b;",
            "  if (total <= 0) {",
            '    return "zero";',
            "  }",
            "  return String(total * 100);",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
        writeRealIntent(dir, [
          "src/billing/copy.ts",
          "src/billing/webhook.ts",
        ]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: false,
          code: "duplicate_of",
          file: "src/billing/copy.ts",
          match: {
            file: "src/billing/badge.tsx",
            name: "formatAmount",
          },
        });
      },
      (dir) => {
        const tsconfigPath = path.join(dir, "tsconfig.json");
        const parsed = JSON.parse(fs.readFileSync(tsconfigPath, "utf8"));
        parsed.compilerOptions.jsx = "preserve";
        parsed.include = ["src/**/*.ts", "src/**/*.tsx"];
        fs.writeFileSync(tsconfigPath, JSON.stringify(parsed, null, 2), "utf8");
        fs.writeFileSync(
          path.join(dir, "src", "billing", "badge.tsx"),
          [
            "export function formatAmount(x: number, y: number): string {",
            "  const sum = x + y;",
            "  if (sum <= 0) {",
            '    return "none";',
            "  }",
            "  return String(sum * 50);",
            "}",
            "",
          ].join("\n"),
          "utf8",
        );
      },
    );
  });

  it("3. terminates timed-out commands via process-tree kill and resolves exitCode 124 within 10s", async () => {
    const start = Date.now();
    const result = await runTestCommand(
      repoRoot,
      ["node", "-e", "setTimeout(()=>{},60000)"],
      { timeoutMs: 1500 },
    );
    const elapsedMs = Date.now() - start;

    assert.equal(result.status, "ran");
    if (result.status === "ran") {
      assert.equal(result.exitCode, 124);
      assert.equal(result.timedOut, true);
    }
    assert.ok(
      elapsedMs < 10_000,
      `Expected timeout to resolve within 10s, took ${elapsedMs}ms`,
    );
  });

  it('4. rejects base refs starting with "-" or containing a NUL with config_invalid', async () => {
    await withGitFixture(async (dir) => {
      const dashResult = await runGate(dir, { base: "--foo" });
      assert.equal(dashResult.ok, false);
      if (!dashResult.ok) {
        assert.equal(dashResult.code, "config_invalid");
        if (dashResult.code === "config_invalid") {
          assert.match(dashResult.error, /must not start with "-"/);
        }
      }

      const nulResult = await runGate(dir, { base: "main\0evil" });
      assert.equal(nulResult.ok, false);
      if (!nulResult.ok) {
        assert.equal(nulResult.code, "config_invalid");
        if (nulResult.code === "config_invalid") {
          assert.match(nulResult.error, /NUL/);
        }
      }
    });
  });

  it(
    '5. classifies missing win32 cmd.exe targets like ["nonexistent.cmd"] as not_run / tests_not_run',
    { skip: process.platform !== "win32" },
    async () => {
      const direct = await runTestCommand(repoRoot, ["nonexistent.cmd"]);
      assert.equal(direct.status, "not_run");
      assert.deepEqual(direct.command, ["nonexistent.cmd"]);

      await withGitFixture(
        async (dir) => {
          const webhookPath = path.join(dir, "src", "billing", "webhook.ts");
          fs.appendFileSync(webhookPath, "\n// small change\n", "utf8");
          writeRealIntent(dir, ["src/billing/webhook.ts"]);

          const gateResult = await runGate(dir);
          assert.deepEqual(gateResult, {
            ok: false,
            code: "tests_not_run",
            command: ["nonexistent.cmd"],
          });
        },
        (dir) => {
          const cfgPath = path.join(dir, "brain.config.yaml");
          const cfg = fs
            .readFileSync(cfgPath, "utf8")
            .replace(
              'command: ["node", "--test"]',
              'command: ["nonexistent.cmd"]',
            );
          fs.writeFileSync(cfgPath, cfg, "utf8");
        },
      );
    },
  );

  it("6a. ignores working-tree edits to brain.config.yaml test.command and runs the baseline command", async () => {
    await withGitFixture(
      async (dir) => {
        const cfgPath = path.join(dir, "brain.config.yaml");
        fs.writeFileSync(
          cfgPath,
          fs
            .readFileSync(cfgPath, "utf8")
            .replace(
              'command: ["node", "-e", "console.error(\'baseline-main-fail\'); process.exit(1)"]',
              'command: ["node", "-e", "process.exit(0)"]',
            ),
          "utf8",
        );
        fs.appendFileSync(
          path.join(dir, "src", "billing", "webhook.ts"),
          "\n// small edit\n",
          "utf8",
        );
        writeRealIntent(dir, ["brain.config.yaml", "src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok && result.code === "tests_failed") {
          assert.match(result.output, /baseline-main-fail/);
        } else {
          assert.fail(`Expected tests_failed, got ${JSON.stringify(result)}`);
        }
      },
      (dir) => {
        const cfgPath = path.join(dir, "brain.config.yaml");
        fs.writeFileSync(
          cfgPath,
          fs
            .readFileSync(cfgPath, "utf8")
            .replace(
              'command: ["node", "--test"]',
              'command: ["node", "-e", "console.error(\'baseline-main-fail\'); process.exit(1)"]',
            ),
          "utf8",
        );
      },
    );
  });

  it("6b. ignores a declared working-tree edit weakening an invariant and runs the baseline invariant", async () => {
    await withGitFixture(
      async (dir) => {
        const invPath = path.join(
          dir,
          ".brain",
          "invariants",
          "no-double-charge.yaml",
        );
        fs.writeFileSync(
          invPath,
          fs
            .readFileSync(invPath, "utf8")
            .replace(
              'command: ["node", "-e", "console.error(\'baseline-inv-fail\'); process.exit(1)"]',
              'command: ["node", "-e", "process.exit(0)"]',
            ),
          "utf8",
        );
        fs.appendFileSync(
          path.join(dir, "src", "billing", "webhook.ts"),
          "\n// small edit\n",
          "utf8",
        );
        writeRealIntent(dir, [
          ".brain/invariants/no-double-charge.yaml",
          "src/billing/webhook.ts",
        ]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok && result.code === "invariant_failed") {
          assert.equal(result.id, "no-double-charge");
          assert.match(result.output, /baseline-inv-fail/);
        } else {
          assert.fail(
            `Expected invariant_failed, got ${JSON.stringify(result)}`,
          );
        }
      },
      (dir) => {
        const invPath = path.join(
          dir,
          ".brain",
          "invariants",
          "no-double-charge.yaml",
        );
        fs.writeFileSync(
          invPath,
          fs
            .readFileSync(invPath, "utf8")
            .replace(
              'command: ["node", "--test", "src/billing/webhook.test.ts"]',
              'command: ["node", "-e", "console.error(\'baseline-inv-fail\'); process.exit(1)"]',
            ),
          "utf8",
        );
      },
    );
  });

  it("6c. blocks changes matching baseline scope.deny with undeclared_file even when declared in the intent", async () => {
    await withGitFixture(async (dir) => {
      fs.appendFileSync(
        path.join(dir, "src", "auth", "session.ts"),
        "\n// attempted edit in denied scope\n",
        "utf8",
      );
      writeRealIntent(dir, ["src/auth/session.ts", "src/billing/webhook.ts"]);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      });
    });
  });

  it("6d. first-adoption fallback: passes a clean diff when baseline has no brain.config.yaml and working tree adds it", async () => {
    let savedConfigText = "";
    await withGitFixture(
      async (dir) => {
        fs.writeFileSync(
          path.join(dir, "brain.config.yaml"),
          savedConfigText,
          "utf8",
        );
        fs.appendFileSync(
          path.join(dir, "src", "billing", "webhook.ts"),
          "\n// clean change during first adoption\n",
          "utf8",
        );
        writeRealIntent(dir, ["brain.config.yaml", "src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: true,
          summary: {
            intent:
              "A second delivery of the same event id does not create a second charge.",
            files:
              ".brain/intents/pay-webhook-retry.yaml, brain.config.yaml, src/billing/webhook.ts",
            copies: "none",
            tests: "node --test passed",
          },
        });
      },
      (dir) => {
        const cfgPath = path.join(dir, "brain.config.yaml");
        savedConfigText = fs.readFileSync(cfgPath, "utf8");
        fs.rmSync(cfgPath);
      },
    );
  });
});
