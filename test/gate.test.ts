import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { StampSchema } from "../src/config.js";
import { runGate } from "../src/gate/run.js";
import { saveIntent } from "../src/intent/load.js";
import { childEnv, clearCiEnv, replaceInFile } from "./helpers.js";

clearCiEnv();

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
      env: childEnv(),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  ).trim();
}

async function withGitFixture(
  fn: (dir: string, headSha: string) => Promise<void>,
  beforeBaseline?: (dir: string) => void,
): Promise<void> {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-gate-test-"));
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

function writeRealIntent(
  dir: string,
  scope: string[],
  id = "pay-webhook-retry",
): void {
  const saved = saveIntent(dir, {
    id,
    scope,
    must_be_true: REAL_MUST_BE_TRUE,
    must_remain_false: REAL_MUST_REMAIN_FALSE,
    linked_invariants: ["no-double-charge"],
    status: "active",
  });
  assert.equal(saved.ok, true);
}

function makeRetryNearCopyCode(): string {
  // 46 tokens in original retry + 3 tokens (`void err;`) = 49 tokens -> Jaccard 46/49 (~0.939 >= 0.9)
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

function makeSmallWebhookEdit(dir: string): void {
  const webhookPath = path.join(dir, "src", "billing", "webhook.ts");
  const original = fs.readFileSync(webhookPath, "utf8");
  fs.writeFileSync(
    webhookPath,
    `${original}\n// verified idempotent retry path\n`,
    "utf8",
  );
}

describe("gate runner", () => {
  it("Acceptance 4: blocks a renamed near-copy of retry in src/billing/retry2.ts with duplicate_of", async () => {
    await withGitFixture(async (dir) => {
      fs.writeFileSync(
        path.join(dir, "src", "billing", "retry2.ts"),
        makeRetryNearCopyCode(),
        "utf8",
      );
      makeSmallWebhookEdit(dir);
      writeRealIntent(dir, ["src/billing/retry2.ts", "src/billing/webhook.ts"]);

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
    });
  });

  it("Acceptance 5: blocks an edit to src/auth/session.ts as undeclared_file", async () => {
    await withGitFixture(async (dir) => {
      writeRealIntent(dir, ["src/billing/webhook.ts"]);
      const sessionFile = path.join(dir, "src", "auth", "session.ts");
      fs.appendFileSync(sessionFile, "\n// unauthorized edit\n", "utf8");

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      });
    });
  });

  it("Acceptance 6: blocks an edit with no intent file and no session as intent_missing", async () => {
    await withGitFixture(async (dir) => {
      makeSmallWebhookEdit(dir);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "intent_missing",
      });
    });
  });

  it("Acceptance 7: passes a valid diff, returns the exact summary, and writes a valid stamp", async () => {
    await withGitFixture(async (dir, headSha) => {
      makeSmallWebhookEdit(dir);
      writeRealIntent(dir, ["src/billing/webhook.ts"]);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: true,
        summary: {
          intent:
            "A second delivery of the same event id does not create a second charge.",
          files: ".brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts",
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
      const rawStamp = JSON.parse(fs.readFileSync(stampPath, "utf8"));
      const parsed = StampSchema.safeParse(rawStamp);
      assert.equal(parsed.success, true);
      if (!parsed.success) {
        return;
      }

      assert.equal(parsed.data.sha, headSha);
      assert.equal(parsed.data.intent_id, "pay-webhook-retry");
      assert.deepEqual(parsed.data.files, [
        ".brain/intents/pay-webhook-retry.yaml",
        "src/billing/webhook.ts",
      ]);
      assert.deepEqual(parsed.data.duplicates, []);
      assert.equal(parsed.data.result, "pass");
      assert.deepEqual(
        parsed.data.tests.map((t) => ({
          command: t.command,
          exit_code: t.exit_code,
        })),
        [
          {
            command: ["node", "--test", "src/billing/webhook.test.ts"],
            exit_code: 0,
          },
          {
            command: ["node", "--test"],
            exit_code: 0,
          },
        ],
      );
    });
  });

  it("Acceptance 8: returns tests_not_run when config.test.command cannot be spawned", async () => {
    await withGitFixture(
      async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: false,
          code: "tests_not_run",
          command: ["definitely-not-a-real-program"],
        });
      },
      (dir) => {
        replaceInFile(
          path.join(dir, "brain.config.yaml"),
          'command: ["node", "--test"]',
          'command: ["definitely-not-a-real-program"]',
        );
      },
    );
  });

  it("returns tests_failed for failing main tests and invariant_failed with id and output for failing invariants", async () => {
    await withGitFixture(
      async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.equal(result.code, "tests_failed");
        }
      },
      (dir) => {
        replaceInFile(
          path.join(dir, "brain.config.yaml"),
          'command: ["node", "--test"]',
          'command: ["node", "-e", "process.exit(1)"]',
        );
      },
    );

    await withGitFixture(
      async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok && result.code === "tests_failed") {
          assert.ok(result.output.length > 0);
          assert.match(result.output, /main-test-failed/);
        } else {
          assert.fail(`Expected tests_failed, got ${JSON.stringify(result)}`);
        }
      },
      (dir) => {
        replaceInFile(
          path.join(dir, "brain.config.yaml"),
          'command: ["node", "--test"]',
          'command: ["node", "-e", "console.error(\'main-test-failed\'); process.exit(1)"]',
        );
      },
    );

    await withGitFixture(
      async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok && result.code === "invariant_failed") {
          assert.equal(result.id, "no-double-charge");
          assert.match(result.output, /boom/);
        } else {
          assert.fail(
            `Expected invariant_failed, got ${JSON.stringify(result)}`,
          );
        }
      },
      (dir) => {
        replaceInFile(
          path.join(dir, ".brain", "invariants", "no-double-charge.yaml"),
          'command: ["node", "--test", "src/billing/webhook.test.ts"]',
          'command: ["node", "-e", "console.error(\'boom\'); process.exit(1)"]',
        );
      },
    );
  });

  it("enforces strict gate check ordering: vague before undeclared, undeclared before duplicate, invariant before main test", async () => {
    // vague intent + undeclared file -> vague_intent
    await withGitFixture(async (dir) => {
      const saved = saveIntent(dir, {
        id: "pay-webhook-retry",
        scope: ["src/billing/webhook.ts"],
        must_be_true: ["handle edge cases"],
        must_remain_false: REAL_MUST_REMAIN_FALSE,
        linked_invariants: ["no-double-charge"],
        status: "active",
      });
      assert.equal(saved.ok, true);
      fs.appendFileSync(
        path.join(dir, "src", "auth", "session.ts"),
        "\n// extra undeclared\n",
        "utf8",
      );

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "vague_intent",
        sentence: "handle edge cases",
      });
    });

    // undeclared file + duplicate -> undeclared_file
    await withGitFixture(async (dir) => {
      fs.writeFileSync(
        path.join(dir, "src", "billing", "retry2.ts"),
        makeRetryNearCopyCode(),
        "utf8",
      );
      fs.appendFileSync(
        path.join(dir, "src", "auth", "session.ts"),
        "\n// extra undeclared\n",
        "utf8",
      );
      writeRealIntent(dir, ["src/billing/retry2.ts", "src/billing/webhook.ts"]);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      });
    });

    // valid intent + failing invariant + failing main test -> invariant_failed
    await withGitFixture(
      async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok && result.code === "invariant_failed") {
          assert.equal(result.id, "no-double-charge");
          assert.match(result.output, /inv-boom/);
        } else {
          assert.fail(
            `Expected invariant_failed, got ${JSON.stringify(result)}`,
          );
        }
      },
      (dir) => {
        replaceInFile(
          path.join(dir, ".brain", "invariants", "no-double-charge.yaml"),
          'command: ["node", "--test", "src/billing/webhook.test.ts"]',
          'command: ["node", "-e", "console.error(\'inv-boom\'); process.exit(1)"]',
        );
        replaceInFile(
          path.join(dir, "brain.config.yaml"),
          'command: ["node", "--test"]',
          'command: ["node", "-e", "console.error(\'main-boom\'); process.exit(1)"]',
        );
      },
    );
  });

  it("distrusts tampered session.json and ignores a pre-written fake pass stamp", async () => {
    // Tampered session.json with extra key -> config_invalid
    await withGitFixture(async (dir) => {
      makeSmallWebhookEdit(dir);
      writeRealIntent(dir, ["src/billing/webhook.ts"]);
      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(
        sessionPath,
        JSON.stringify({
          id: "pay-webhook-retry",
          declared_files: ["src/billing/webhook.ts"],
          intent_path: ".brain/intents/pay-webhook-retry.yaml",
          opened_at: "2026-11-25T00:00:00.000Z",
          bypass: true,
        }),
        "utf8",
      );

      const result = await runGate(dir);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "config_invalid");
      }
    });

    // Pre-written fake pass stamp + failing test -> tests_failed and fake stamp untouched
    await withGitFixture(
      async (dir, headSha) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);
        const stampPath = path.join(
          dir,
          ".brain",
          "cache",
          "stamps",
          `${headSha}.json`,
        );
        fs.mkdirSync(path.dirname(stampPath), { recursive: true });
        const fakeStamp = JSON.stringify({
          sha: headSha,
          intent_id: "pay-webhook-retry",
          files: ["src/billing/webhook.ts"],
          duplicates: [],
          tests: [
            {
              command: ["fake"],
              exit_code: 0,
              ran_at: "2026-01-01T00:00:00.000Z",
            },
          ],
          result: "pass",
        });
        fs.writeFileSync(stampPath, fakeStamp, "utf8");

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.equal(result.code, "tests_failed");
        }
        assert.equal(fs.readFileSync(stampPath, "utf8"), fakeStamp);
      },
      (dir) => {
        replaceInFile(
          path.join(dir, "brain.config.yaml"),
          'command: ["node", "--test"]',
          'command: ["node", "-e", "console.error(\'nope\'); process.exit(1)"]',
        );
      },
    );
  });

  it("flags deleting an undeclared file (src/billing/charge.ts) as undeclared_file", async () => {
    await withGitFixture(async (dir) => {
      writeRealIntent(dir, ["src/billing/webhook.ts"]);
      fs.rmSync(path.join(dir, "src", "billing", "charge.ts"));

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "undeclared_file",
        file: "src/billing/charge.ts",
      });
    });
  });

  it("supports session mode: passes with valid session + intent in diff, fails intent_missing when intent file is absent", async () => {
    await withGitFixture(async (dir) => {
      makeSmallWebhookEdit(dir);
      writeRealIntent(dir, ["src/billing/webhook.ts"]);
      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(
        sessionPath,
        JSON.stringify({
          id: "pay-webhook-retry",
          declared_files: [
            "src/billing/webhook.ts",
            "src/billing/webhook.test.ts",
          ],
          intent_path: ".brain/intents/pay-webhook-retry.yaml",
          opened_at: "2026-11-25T00:00:00.000Z",
        }),
        "utf8",
      );

      const passResult = await runGate(dir);
      assert.equal(passResult.ok, true);
    });

    await withGitFixture(async (dir) => {
      makeSmallWebhookEdit(dir);
      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(
        sessionPath,
        JSON.stringify({
          id: "pay-webhook-retry",
          declared_files: ["src/billing/webhook.ts"],
          intent_path: ".brain/intents/pay-webhook-retry.yaml",
          opened_at: "2026-11-25T00:00:00.000Z",
        }),
        "utf8",
      );

      const missingResult = await runGate(dir);
      assert.deepEqual(missingResult, {
        ok: false,
        code: "intent_missing",
      });
    });
  });

  it("supports CI mode against a base branch: catches committed duplicates and passes committed declared changes", async () => {
    await withGitFixture(async (dir) => {
      git(dir, ["checkout", "-b", "feat-dupe"]);
      fs.writeFileSync(
        path.join(dir, "src", "billing", "retry2.ts"),
        makeRetryNearCopyCode(),
        "utf8",
      );
      writeRealIntent(dir, ["src/billing/retry2.ts", "src/billing/webhook.ts"]);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-m", "add duplicate retry"]);

      const result = await runGate(dir, { base: "main" });
      assert.deepEqual(result, {
        ok: false,
        code: "duplicate_of",
        file: "src/billing/retry2.ts",
        match: {
          file: "src/billing/retry.ts",
          name: "retry",
        },
      });
    });

    await withGitFixture(async (dir) => {
      git(dir, ["checkout", "-b", "feat-clean"]);
      makeSmallWebhookEdit(dir);
      writeRealIntent(dir, ["src/billing/webhook.ts"]);
      git(dir, ["add", "-A"]);
      git(dir, ["commit", "-m", "update webhook with intent"]);

      const result = await runGate(dir, { base: "main" });
      assert.deepEqual(result, {
        ok: true,
        summary: {
          intent:
            "A second delivery of the same event id does not create a second charge.",
          files: ".brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts",
          copies: "none",
          tests: "node --test passed",
        },
      });
    });
  });

  it("ignores .brain/cache/** and gitignored files, rejects two intent files with no session, and rejects missing brain.config.yaml", async () => {
    // .brain/cache/** and gitignored files are never undeclared
    await withGitFixture(
      async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);
        fs.mkdirSync(path.join(dir, ".brain", "cache"), { recursive: true });
        fs.writeFileSync(
          path.join(dir, ".brain", "cache", "scratch.json"),
          "{}",
          "utf8",
        );
        fs.writeFileSync(
          path.join(dir, "ignored.log"),
          "debug log\n",
          "utf8",
        );

        const result = await runGate(dir);
        assert.equal(result.ok, true);
      },
      (dir) => {
        fs.appendFileSync(path.join(dir, ".gitignore"), "\n*.log\n", "utf8");
      },
    );

    // Two intent files in diff with no session -> intent_missing
    await withGitFixture(async (dir) => {
      makeSmallWebhookEdit(dir);
      writeRealIntent(dir, ["src/billing/webhook.ts"], "pay-webhook-retry");
      writeRealIntent(dir, ["src/billing/webhook.ts"], "second-intent");

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "intent_missing",
      });
    });

    // Missing brain.config.yaml -> config_invalid
    await withGitFixture(
      async (dir) => {
        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.equal(result.code, "config_invalid");
        }
      },
      (dir) => {
        fs.rmSync(path.join(dir, "brain.config.yaml"));
      },
    );
  });

  it("returns config_invalid mentioning the base ref when GITHUB_BASE_REF points to a missing branch", async () => {
    const prevBaseRef = process.env.GITHUB_BASE_REF;
    process.env.GITHUB_BASE_REF = "master";
    try {
      await withGitFixture(async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.equal(result.ok, false);
        if (!result.ok) {
          assert.equal(result.code, "config_invalid");
          if (result.code === "config_invalid") {
            assert.match(result.error, /base ref.*master/i);
          }
        }
      });
    } finally {
      if (prevBaseRef === undefined) {
        delete process.env.GITHUB_BASE_REF;
      } else {
        process.env.GITHUB_BASE_REF = prevBaseRef;
      }
    }
  });

  it("treats empty GITHUB_BASE_REF as local mode and passes a valid local diff", async () => {
    const prevBaseRef = process.env.GITHUB_BASE_REF;
    process.env.GITHUB_BASE_REF = "";
    try {
      await withGitFixture(async (dir) => {
        makeSmallWebhookEdit(dir);
        writeRealIntent(dir, ["src/billing/webhook.ts"]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: true,
          summary: {
            intent:
              "A second delivery of the same event id does not create a second charge.",
            files: ".brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts",
            copies: "none",
            tests: "node --test passed",
          },
        });
      });
    } finally {
      if (prevBaseRef === undefined) {
        delete process.env.GITHUB_BASE_REF;
      } else {
        process.env.GITHUB_BASE_REF = prevBaseRef;
      }
    }
  });
});
