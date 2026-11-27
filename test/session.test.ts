import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { SessionSchema, StampSchema } from "../src/config.js";
import { runGate } from "../src/gate/run.js";
import { saveIntent } from "../src/intent/load.js";
import {
  declareIntent,
  GITIGNORE_WARNING,
  loadSession,
  recordWrite,
  widenScope,
} from "../src/session.js";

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
  fn: (dir: string, headSha: string) => Promise<void>,
  beforeBaseline?: (dir: string) => void,
): Promise<void> {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "brain-session-test-"),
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
    const headSha = git(repoDir, ["rev-parse", "HEAD"]);
    await fn(repoDir, headSha);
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

describe("session, declareIntent, widenScope, recordWrite", () => {
  it("1. declares concrete intent, writes exact YAML and session.json, and slugifies task id", async () => {
    await withGitFixture(async (dir) => {
      const res = await declareIntent(dir, {
        id: "pay-webhook-retry",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });

      assert.equal(res.ok, true);
      if (!res.ok) {
        return;
      }

      assert.deepEqual(res.intent, {
        id: "pay-webhook-retry",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
        linked_invariants: ["no-double-charge"],
        status: "active",
      });
      assert.deepEqual(res.warnings, []);

      const intentPath = path.join(
        dir,
        ".brain",
        "intents",
        "pay-webhook-retry.yaml",
      );
      assert.equal(fs.existsSync(intentPath), true);
      const parsedYaml = parseYaml(fs.readFileSync(intentPath, "utf8"));
      assert.deepEqual(parsedYaml, {
        id: "pay-webhook-retry",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
        linked_invariants: ["no-double-charge"],
        status: "active",
      });

      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      assert.equal(fs.existsSync(sessionPath), true);
      const parsedSession = SessionSchema.parse(
        JSON.parse(fs.readFileSync(sessionPath, "utf8")),
      );
      assert.equal(parsedSession.id, "pay-webhook-retry");
      assert.equal(
        parsedSession.intent_path,
        ".brain/intents/pay-webhook-retry.yaml",
      );
      assert.deepEqual(parsedSession.declared_files, [
        "src/billing/webhook.ts",
        "src/billing/webhook.test.ts",
      ]);
      assert.equal(Number.isNaN(Date.parse(parsedSession.opened_at)), false);
      assert.deepEqual(res.session, parsedSession);

      // With only task (no id), slugifies task to exact id
      const taskRes = await declareIntent(dir, {
        task: "Make the billing webhook safe to retry.",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });

      assert.equal(taskRes.ok, true);
      if (!taskRes.ok) {
        return;
      }
      assert.equal(taskRes.intent.id, "make-the-billing-webhook-safe-to-retry");
      assert.equal(taskRes.session.id, "make-the-billing-webhook-safe-to-retry");
      assert.equal(
        taskRes.session.intent_path,
        ".brain/intents/make-the-billing-webhook-safe-to-retry.yaml",
      );
      assert.deepEqual(taskRes.session.declared_files, [
        "src/billing/webhook.ts",
        "src/billing/webhook.test.ts",
      ]);
    });
  });

  it("2. rejects vague intent 'handle edge cases' without writing files or touching an open session", async () => {
    await withGitFixture(async (dir) => {
      const vagueRes = await declareIntent(dir, {
        id: "vague-attempt",
        scope: ["src/billing/webhook.ts"],
        must_be_true: ["handle edge cases"],
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });

      assert.deepEqual(vagueRes, {
        ok: false,
        code: "vague_intent",
        sentence: "handle edge cases",
      });
      assert.equal(
        fs.existsSync(
          path.join(dir, ".brain", "intents", "vague-attempt.yaml"),
        ),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(dir, ".brain", "cache", "session.json")),
        false,
      );

      // Now open a valid session and verify a subsequent vague declare leaves it byte-identical
      const validRes = await declareIntent(dir, {
        id: "open-session-one",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(validRes.ok, true);

      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      const beforeBytes = fs.readFileSync(sessionPath);

      const secondVague = await declareIntent(dir, {
        id: "vague-attempt-two",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: ["handle edge cases"],
      });

      assert.deepEqual(secondVague, {
        ok: false,
        code: "vague_intent",
        sentence: "handle edge cases",
      });
      assert.equal(
        fs.existsSync(
          path.join(dir, ".brain", "intents", "vague-attempt-two.yaml"),
        ),
        false,
      );
      const afterBytes = fs.readFileSync(sessionPath);
      assert.deepEqual(afterBytes, beforeBytes);
    });
  });

  it("3. a second valid declare replaces the active session", async () => {
    await withGitFixture(async (dir) => {
      const first = await declareIntent(dir, {
        id: "first-intent",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(first.ok, true);

      const second = await declareIntent(dir, {
        id: "second-intent",
        scope: ["src/billing/charge.ts"],
        must_be_true: [
          "The charge function rejects any charge whose amountCents is 0 or negative.",
        ],
        must_remain_false: [
          "A valid charge with positive amountCents is rejected by charge.",
        ],
      });
      assert.equal(second.ok, true);
      if (!second.ok) {
        return;
      }

      const loaded = loadSession(dir);
      assert.equal(loaded.ok, true);
      if (!loaded.ok) {
        return;
      }
      assert.deepEqual(loaded.session, second.session);
      assert.equal(loaded.session?.id, "second-intent");
      assert.equal(
        loaded.session?.intent_path,
        ".brain/intents/second-intent.yaml",
      );
      assert.deepEqual(loaded.session?.declared_files, [
        "src/billing/charge.ts",
      ]);
    });
  });

  it("4. rejects invalid or denied scope paths without writing, and accepts a non-existent scope file", async () => {
    await withGitFixture(async (dir) => {
      const invalidScopes: Array<{ label: string; scope: string[] }> = [
        { label: "glob star", scope: ["src/billing/*.ts"] },
        { label: "glob question", scope: ["src/billing/webhook.t?"] },
        { label: "parent traversal", scope: ["../outside.ts"] },
        { label: "nested traversal", scope: ["src/../src/billing/webhook.ts"] },
        { label: "posix absolute", scope: ["/src/billing/webhook.ts"] },
        {
          label: "windows absolute",
          scope: ["C:\\repo\\src\\billing\\webhook.ts"],
        },
        { label: ".git prefix", scope: [".git/x"] },
        { label: ".brain/cache prefix", scope: [".brain/cache/session.json"] },
        { label: "node_modules prefix", scope: ["node_modules/pkg/index.ts"] },
        { label: "scope.deny match", scope: ["src/auth/session.ts"] },
      ];

      for (const testCase of invalidScopes) {
        const res = await declareIntent(dir, {
          id: "rejected-scope",
          scope: testCase.scope,
          must_be_true: REAL_MUST_BE_TRUE,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
        });
        assert.equal(
          res.ok,
          false,
          `Expected ${testCase.label} to be rejected`,
        );
        if (!res.ok) {
          assert.equal(
            res.code,
            "config_invalid",
            `Expected config_invalid for ${testCase.label}`,
          );
        }
        assert.equal(
          fs.existsSync(
            path.join(dir, ".brain", "intents", "rejected-scope.yaml"),
          ),
          false,
          `Expected no intent file written for ${testCase.label}`,
        );
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "cache", "session.json")),
          false,
          `Expected no session file written for ${testCase.label}`,
        );
      }

      // Also reject unknown linked_invariants and extra strict-schema fields
      const unknownInv = await declareIntent(dir, {
        id: "bad-inv",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
        linked_invariants: ["does-not-exist"],
      });
      assert.equal(unknownInv.ok, false);
      if (!unknownInv.ok) {
        assert.equal(unknownInv.code, "config_invalid");
      }

      const extraField = await declareIntent(dir, {
        id: "bad-shape",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
        extra_unknown_key: true,
      });
      assert.equal(extraField.ok, false);
      if (!extraField.ok) {
        assert.equal(extraField.code, "config_invalid");
      }

      // Non-existent scope file is allowed (a new file)
      const newFileRes = await declareIntent(dir, {
        id: "add-new-billing-file",
        scope: ["src/billing/new-ledger.ts"],
        must_be_true: [
          "The new billing ledger records status 'posted' after 1 valid payment.",
        ],
        must_remain_false: [
          "The new billing ledger records status 'duplicate' for 0 retries.",
        ],
      });
      assert.equal(newFileRes.ok, true);
      if (!newFileRes.ok) {
        return;
      }
      assert.deepEqual(newFileRes.intent.scope, ["src/billing/new-ledger.ts"]);
      assert.deepEqual(newFileRes.intent.linked_invariants, [
        "no-double-charge",
      ]);
      assert.deepEqual(newFileRes.session.declared_files, [
        "src/billing/new-ledger.ts",
      ]);
    });
  });

  it("5. refuses id committed at HEAD, but overwrites an untracked intent with the same id", async () => {
    await withGitFixture(
      async (dir) => {
        const committedIntentPath = path.join(
          dir,
          ".brain",
          "intents",
          "committed-intent.yaml",
        );
        const committedBefore = fs.readFileSync(committedIntentPath, "utf8");

        const committedRes = await declareIntent(dir, {
          id: "committed-intent",
          scope: ["src/billing/webhook.ts"],
          must_be_true: REAL_MUST_BE_TRUE,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
        });
        assert.deepEqual(committedRes, {
          ok: false,
          code: "config_invalid",
          error: "intent already exists in git; choose a new id",
        });
        assert.equal(
          fs.readFileSync(committedIntentPath, "utf8"),
          committedBefore,
        );
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "cache", "session.json")),
          false,
        );

        // Create an untracked intent file and verify declareIntent overwrites it
        const firstUntracked = await declareIntent(dir, {
          id: "untracked-intent",
          scope: ["src/billing/webhook.ts"],
          must_be_true: REAL_MUST_BE_TRUE,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
        });
        assert.equal(firstUntracked.ok, true);

        const updatedMustBeTrue = [
          "A second delivery of the same event id returns charged false without calling charge.",
        ];
        const overwritten = await declareIntent(dir, {
          id: "untracked-intent",
          scope: ["src/billing/webhook.ts"],
          must_be_true: updatedMustBeTrue,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
        });
        assert.equal(overwritten.ok, true);
        if (!overwritten.ok) {
          return;
        }
        assert.deepEqual(overwritten.intent.must_be_true, updatedMustBeTrue);
        const onDisk = parseYaml(
          fs.readFileSync(
            path.join(dir, ".brain", "intents", "untracked-intent.yaml"),
            "utf8",
          ),
        );
        assert.deepEqual(onDisk.must_be_true, updatedMustBeTrue);
      },
      (dir) => {
        const saved = saveIntent(dir, {
          id: "committed-intent",
          scope: ["src/billing/webhook.ts"],
          must_be_true: REAL_MUST_BE_TRUE,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
          linked_invariants: ["no-double-charge"],
          status: "active",
        });
        assert.equal(saved.ok, true);
      },
    );
  });

  it("6. widenScope enforces connections, deny-wins, sibling tests, invalid paths, idempotency, and missing session", async () => {
    await withGitFixture(async (dir) => {
      // No session -> intent_missing
      assert.deepEqual(widenScope(dir, "src/billing/charge.ts"), {
        ok: false,
        code: "intent_missing",
      });

      const decl = await declareIntent(dir, {
        id: "widen-test",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(decl.ok, true);
      if (!decl.ok) {
        return;
      }
      const initialOpenedAt = decl.session.opened_at;

      // charge.ts is imported by webhook.ts -> ok and appended
      const widenCharge = widenScope(dir, "src/billing/charge.ts");
      assert.deepEqual(widenCharge, {
        ok: true,
        declared_files: [
          "src/billing/webhook.ts",
          "src/billing/webhook.test.ts",
          "src/billing/charge.ts",
        ],
      });

      // retry.ts is unconnected -> widen_refused
      assert.deepEqual(widenScope(dir, "src/billing/retry.ts"), {
        ok: false,
        code: "widen_refused",
        file: "src/billing/retry.ts",
      });

      // src/auth/session.ts is denied -> widen_refused
      assert.deepEqual(widenScope(dir, "src/auth/session.ts"), {
        ok: false,
        code: "widen_refused",
        file: "src/auth/session.ts",
      });

      // New src/auth/uses-webhook.ts importing webhook.ts -> STILL widen_refused (deny wins)
      fs.writeFileSync(
        path.join(dir, "src", "auth", "uses-webhook.ts"),
        [
          'import { handleBillingWebhook } from "../billing/webhook.ts";',
          "export function checkWebhook() { return typeof handleBillingWebhook; }",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.deepEqual(widenScope(dir, "src/auth/uses-webhook.ts"), {
        ok: false,
        code: "widen_refused",
        file: "src/auth/uses-webhook.ts",
      });

      // New src/billing/audit.ts importing webhook.ts -> ok
      fs.writeFileSync(
        path.join(dir, "src", "billing", "audit.ts"),
        [
          'import { handleBillingWebhook } from "./webhook.ts";',
          "export function auditWebhook() { return typeof handleBillingWebhook; }",
          "",
        ].join("\n"),
        "utf8",
      );
      assert.deepEqual(widenScope(dir, "src/billing/audit.ts"), {
        ok: true,
        declared_files: [
          "src/billing/webhook.ts",
          "src/billing/webhook.test.ts",
          "src/billing/charge.ts",
          "src/billing/audit.ts",
        ],
      });

      // src/billing/charge.test.ts when charge.ts is declared -> ok even though it does not exist
      assert.equal(
        fs.existsSync(path.join(dir, "src", "billing", "charge.test.ts")),
        false,
      );
      assert.deepEqual(widenScope(dir, "src/billing/charge.test.ts"), {
        ok: true,
        declared_files: [
          "src/billing/webhook.ts",
          "src/billing/webhook.test.ts",
          "src/billing/charge.ts",
          "src/billing/audit.ts",
          "src/billing/charge.test.ts",
        ],
      });

      // Non-existent non-test file -> widen_refused
      assert.deepEqual(widenScope(dir, "src/billing/does-not-exist.ts"), {
        ok: false,
        code: "widen_refused",
        file: "src/billing/does-not-exist.ts",
      });

      // "../x.ts" -> widen_refused
      assert.deepEqual(widenScope(dir, "../x.ts"), {
        ok: false,
        code: "widen_refused",
        file: "../x.ts",
      });

      // Widening the same file twice leaves one entry and keeps other session fields unchanged
      const widenAgain = widenScope(dir, "src/billing/charge.ts");
      assert.deepEqual(widenAgain, {
        ok: true,
        declared_files: [
          "src/billing/webhook.ts",
          "src/billing/webhook.test.ts",
          "src/billing/charge.ts",
          "src/billing/audit.ts",
          "src/billing/charge.test.ts",
        ],
      });

      const loaded = loadSession(dir);
      assert.equal(loaded.ok, true);
      if (loaded.ok && loaded.session) {
        assert.equal(loaded.session.id, "widen-test");
        assert.equal(
          loaded.session.intent_path,
          ".brain/intents/widen-test.yaml",
        );
        assert.equal(loaded.session.opened_at, initialOpenedAt);
        assert.equal(
          loaded.session.declared_files.filter(
            (f) => f === "src/billing/charge.ts",
          ).length,
          1,
        );
      }
    });
  });

  it("7. recordWrite is advisory, checks declared/intent/widened/undeclared paths, and leaves session.json byte-identical", async () => {
    await withGitFixture(async (dir) => {
      // No session -> intent_missing
      assert.deepEqual(recordWrite(dir, "src/billing/webhook.ts"), {
        ok: false,
        code: "intent_missing",
      });

      const decl = await declareIntent(dir, {
        id: "record-write-test",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(decl.ok, true);

      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      const beforeInitial = fs.readFileSync(sessionPath);

      // Declared file -> ok
      assert.deepEqual(recordWrite(dir, "src/billing/webhook.ts"), {
        ok: true,
      });
      // Sibling test in declared_files -> ok
      assert.deepEqual(recordWrite(dir, "src/billing/webhook.test.ts"), {
        ok: true,
      });
      // Intent path -> ok
      assert.deepEqual(
        recordWrite(dir, ".brain/intents/record-write-test.yaml"),
        { ok: true },
      );
      // Undeclared denied file -> undeclared_file
      assert.deepEqual(recordWrite(dir, "src/auth/session.ts"), {
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      });
      // Undeclared unconnected file -> undeclared_file
      assert.deepEqual(recordWrite(dir, "src/billing/charge.ts"), {
        ok: false,
        code: "undeclared_file",
        file: "src/billing/charge.ts",
      });

      // session.json byte-identical after recordWrite calls
      assert.deepEqual(fs.readFileSync(sessionPath), beforeInitial);

      // Widen charge.ts, then recordWrite allows it and still does not modify session.json
      const widened = widenScope(dir, "src/billing/charge.ts");
      assert.equal(widened.ok, true);
      const beforeAfterWiden = fs.readFileSync(sessionPath);

      assert.deepEqual(recordWrite(dir, "src/billing/charge.ts"), {
        ok: true,
      });
      assert.deepEqual(fs.readFileSync(sessionPath), beforeAfterWiden);
    });
  });

  it("8. end-to-end with real declareIntent, widenScope, and runGate", async () => {
    await withGitFixture(async (dir, headSha) => {
      const decl = await declareIntent(dir, {
        id: "e2e-webhook-retry",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(decl.ok, true);

      // Edit webhook.ts with a harmless unique function
      const webhookPath = path.join(dir, "src", "billing", "webhook.ts");
      const originalWebhook = fs.readFileSync(webhookPath, "utf8");
      fs.writeFileSync(
        webhookPath,
        [
          originalWebhook.trimEnd(),
          "",
          "export function formatWebhookEventKey(id: string): string {",
          "  return `event:${id.trim()}`;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const firstGate = await runGate(dir);
      assert.equal(firstGate.ok, true);
      if (firstGate.ok) {
        assert.equal(firstGate.summary.copies, "none");
      }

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
      assert.equal(stamp.sha, headSha);
      assert.equal(stamp.intent_id, "e2e-webhook-retry");
      assert.equal(stamp.result, "pass");

      // Additionally edit src/auth/session.ts -> undeclared_file
      const authSessionPath = path.join(dir, "src", "auth", "session.ts");
      const originalAuth = fs.readFileSync(authSessionPath, "utf8");
      fs.writeFileSync(
        authSessionPath,
        `${originalAuth}\n// unauthorized edit\n`,
        "utf8",
      );

      const blockedGate = await runGate(dir);
      assert.deepEqual(blockedGate, {
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      });

      // Revert src/auth/session.ts, widen charge.ts, edit charge.ts -> gate passes
      fs.writeFileSync(authSessionPath, originalAuth, "utf8");
      const widened = widenScope(dir, "src/billing/charge.ts");
      assert.equal(widened.ok, true);

      const chargePath = path.join(dir, "src", "billing", "charge.ts");
      const originalCharge = fs.readFileSync(chargePath, "utf8");
      fs.writeFileSync(
        chargePath,
        `${originalCharge}\n// widened charge edit\n`,
        "utf8",
      );

      const secondGate = await runGate(dir);
      assert.equal(secondGate.ok, true);
    });
  });

  it("9. compiled CLI status reports session and session_never_passed before check, and clears warning after passing check", async () => {
    await withGitFixture(async (dir) => {
      const decl = await declareIntent(dir, {
        id: "cli-session-flow",
        scope: ["src/billing/webhook.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(decl.ok, true);

      const statusBefore = await runCli(dir, ["status"]);
      assert.equal(statusBefore.exitCode, 0);
      const beforeJson = JSON.parse(statusBefore.stdout) as {
        session: { id: string; intent_path: string } | null;
        warnings: string[];
      };
      assert.deepEqual(beforeJson.session, {
        id: "cli-session-flow",
        intent_path: ".brain/intents/cli-session-flow.yaml",
      });
      assert.equal(beforeJson.warnings.includes("session_never_passed"), true);

      const checkRes = await runCli(dir, ["check"]);
      assert.equal(checkRes.exitCode, 0);
      const checkJson = JSON.parse(checkRes.stdout) as { ok: boolean };
      assert.equal(checkJson.ok, true);

      const statusAfter = await runCli(dir, ["status"]);
      assert.equal(statusAfter.exitCode, 0);
      const afterJson = JSON.parse(statusAfter.stdout) as {
        session: { id: string; intent_path: string } | null;
        warnings: string[];
      };
      assert.deepEqual(afterJson.session, {
        id: "cli-session-flow",
        intent_path: ".brain/intents/cli-session-flow.yaml",
      });
      assert.equal(afterJson.warnings.includes("session_never_passed"), false);
    });
  });

  it("10. emits gitignore warning when .gitignore lacks .brain/cache/ and omits it when present", async () => {
    await withGitFixture(
      async (dir) => {
        // Without .brain/cache/ in .gitignore
        const withoutWarningRes = await declareIntent(dir, {
          id: "warn-gitignore",
          scope: ["src/billing/webhook.ts"],
          must_be_true: REAL_MUST_BE_TRUE,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
        });
        assert.equal(withoutWarningRes.ok, true);
        if (!withoutWarningRes.ok) {
          return;
        }
        assert.deepEqual(withoutWarningRes.warnings, [GITIGNORE_WARNING]);
        assert.deepEqual(withoutWarningRes.warnings, [
          "add this line to .gitignore: .brain/cache/",
        ]);

        // Add .brain/cache/ to .gitignore -> warning disappears
        fs.writeFileSync(
          path.join(dir, ".gitignore"),
          "dist/\n.brain/cache/\n",
          "utf8",
        );
        const withIgnoreRes = await declareIntent(dir, {
          id: "no-warn-gitignore",
          scope: ["src/billing/webhook.ts"],
          must_be_true: REAL_MUST_BE_TRUE,
          must_remain_false: REAL_MUST_REMAIN_FALSE,
        });
        assert.equal(withIgnoreRes.ok, true);
        if (!withIgnoreRes.ok) {
          return;
        }
        assert.deepEqual(withIgnoreRes.warnings, []);
      },
      (dir) => {
        fs.writeFileSync(path.join(dir, ".gitignore"), "dist/\n", "utf8");
      },
    );
  });

  it("loadSession returns null when absent and config_invalid for corrupt session.json", async () => {
    await withGitFixture(async (dir) => {
      assert.deepEqual(loadSession(dir), { ok: true, session: null });

      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      fs.mkdirSync(path.dirname(sessionPath), { recursive: true });
      fs.writeFileSync(sessionPath, "{ not valid json", "utf8");

      const corruptRes = loadSession(dir);
      assert.equal(corruptRes.ok, false);
      if (!corruptRes.ok) {
        assert.equal(corruptRes.code, "config_invalid");
      }
    });
  });
});
