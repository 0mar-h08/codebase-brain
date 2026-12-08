import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  EXISTING_FOUND_MESSAGE,
  findExisting,
  getTaskContext,
} from "../src/context/pack.js";
import { pathTokens, tokenize } from "../src/context/tokens.js";
import { buildIndex, getIndexPath } from "../src/index/build.js";
import { childEnv, clearCiEnv } from "./helpers.js";

clearCiEnv();

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "billing-webhook");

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

function withTempFixture(
  fn: (dir: string) => void,
  opts?: { initGit?: boolean },
): void {
  const tempRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), "brain-context-test-"),
  );
  const repoDir = path.join(tempRoot, "billing-webhook");
  fs.cpSync(fixtureSource, repoDir, { recursive: true });
  try {
    if (opts?.initGit) {
      git(repoDir, ["init", "-b", "main"]);
      git(repoDir, ["config", "user.name", "Brain Test"]);
      git(repoDir, ["config", "user.email", "brain-test@example.com"]);
      git(repoDir, ["config", "core.autocrlf", "false"]);
      git(repoDir, ["add", "-A"]);
      git(repoDir, ["commit", "-m", "baseline"]);
    }
    fn(repoDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe("context pack and findExisting", () => {
  it("1. Acceptance 1: builds the exact context pack for the billing webhook retry task with no hints", () => {
    withTempFixture(
      (dir) => {
        const res = getTaskContext(dir, {
          task: "Make the billing webhook safe to retry.",
        });

        assert.deepEqual(res, {
          ok: true,
          pack: {
            files: [
              "src/billing/retry.ts",
              "src/billing/webhook.ts",
              "src/billing/charge.ts",
            ],
            callees: [],
            existing: [
              {
                name: "handleBillingWebhook",
                file: "src/billing/webhook.ts",
                why: "name matches: billing, webhook; path matches: billing, webhook",
              },
              {
                name: "retry",
                file: "src/billing/retry.ts",
                why: "name matches: retry; path matches: billing, retry",
              },
            ],
            invariants: [
              {
                id: "no-double-charge",
                statement: "The same webhook event id never charges twice.",
              },
            ],
            patterns: [],
            do_not_touch: ["src/auth/**"],
            test: { command: ["node", "--test"] },
          },
        });

        if (res.ok) {
          assert.equal(res.pack.files.includes("src/billing/webhook.ts"), true);
          assert.equal(res.pack.files.includes("src/billing/retry.ts"), true);
          assert.equal(
            res.pack.files.some(
              (f) => f.endsWith(".test.ts") || f.endsWith(".spec.ts"),
            ),
            false,
          );
          assert.equal(
            res.pack.existing.some(
              (e) => e.name === "retry" && e.file === "src/billing/retry.ts",
            ),
            true,
          );
        }
      },
      { initGit: true },
    );
  });

  it("2. uses valid hints as seeds (files == [webhook.ts], callees == [charge.ts]) and falls back on invalid hints", () => {
    withTempFixture((dir) => {
      const res = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
        hints: ["src/billing/webhook.ts"],
      });

      assert.equal(res.ok, true);
      if (!res.ok) {
        return;
      }

      assert.deepEqual(res.pack.files, ["src/billing/webhook.ts"]);
      assert.deepEqual(res.pack.callees, ["src/billing/charge.ts"]);
      assert.deepEqual(res.pack.invariants, [
        {
          id: "no-double-charge",
          statement: "The same webhook event id never charges twice.",
        },
      ]);
      assert.deepEqual(res.pack.do_not_touch, ["src/auth/**"]);
      assert.deepEqual(res.pack.test, { command: ["node", "--test"] });

      // Invalid hints (traversal, absolute, missing) are ignored and fall back to token seeding
      const fallback = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
        hints: [
          "../outside.ts",
          "/abs/path.ts",
          "C:\\abs\\path.ts",
          "src/billing/nonexistent.ts",
        ],
      });
      assert.equal(fallback.ok, true);
      if (fallback.ok) {
        assert.deepEqual(fallback.pack.files, [
          "src/billing/retry.ts",
          "src/billing/webhook.ts",
          "src/billing/charge.ts",
        ]);
      }
    });
  });

  it("3. returns no_context with empty lists while keeping do_not_touch and test for unrelated tasks", () => {
    withTempFixture((dir) => {
      const res = getTaskContext(dir, {
        task: "Translate the marketing newsletter into Arabic",
      });

      assert.deepEqual(res, {
        ok: false,
        code: "no_context",
        pack: {
          files: [],
          callees: [],
          existing: [],
          invariants: [],
          patterns: [],
          do_not_touch: ["src/auth/**"],
          test: { command: ["node", "--test"] },
        },
      });
    });
  });

  it("4. drops stopwords and short/generic tokens so a stopword-only task returns no_context", () => {
    assert.deepEqual(tokenize("handleBillingWebhook"), [
      "handle",
      "billing",
      "webhook",
    ]);
    assert.deepEqual(tokenize("getHTTPResponse"), ["http", "response"]);
    assert.deepEqual(tokenize("to the and for with make add fix get set"), []);
    assert.deepEqual(pathTokens("src/utils/to-string.ts"), ["utils", "string"]);
    assert.deepEqual(pathTokens("src/lib/index.spec.tsx"), []);

    withTempFixture((dir) => {
      fs.mkdirSync(path.join(dir, "src", "utils"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "src", "utils", "to-string.ts"),
        "export function toStringValue(value: unknown): string { return String(value); }\n",
        "utf8",
      );

      const res = getTaskContext(dir, {
        task: "to the and for with",
      });
      assert.deepEqual(res, {
        ok: false,
        code: "no_context",
        pack: {
          files: [],
          callees: [],
          existing: [],
          invariants: [],
          patterns: [],
          do_not_touch: ["src/auth/**"],
          test: { command: ["node", "--test"] },
        },
      });
    });
  });

  it("5. caps files + callees at 15 in priority order (hints, token matches, callees, importers) while matching invariants on full neighborhood", () => {
    withTempFixture((dir) => {
      fs.mkdirSync(path.join(dir, "src", "gen"), { recursive: true });
      for (let i = 1; i <= 30; i += 1) {
        const num = String(i).padStart(2, "0");
        fs.writeFileSync(
          path.join(dir, "src", "gen", `billing-${num}.ts`),
          [
            'import { handleBillingWebhook } from "../billing/webhook.ts";',
            `export function billingGen${num}() { return typeof handleBillingWebhook; }`,
            "",
          ].join("\n"),
          "utf8",
        );
      }

      // Invariant scoped only to billing-30.ts (outside the 15-file cap, but inside full neighborhood)
      fs.writeFileSync(
        path.join(dir, ".brain", "invariants", "gen-tail.yaml"),
        [
          "id: gen-tail",
          "scope:",
          "  - src/gen/billing-30.ts",
          "statement: Generated tail billing file stays covered.",
          "test:",
          '  command: ["node", "--test"]',
          "severity: block",
          "",
        ].join("\n"),
        "utf8",
      );

      // With hints: hinted file first, callees next, then importers up to 15 total
      const hinted = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
        hints: ["src/billing/webhook.ts"],
      });
      assert.equal(hinted.ok, true);
      if (!hinted.ok) {
        return;
      }
      assert.equal(hinted.pack.files.length + hinted.pack.callees.length, 15);
      assert.equal(hinted.pack.files[0], "src/billing/webhook.ts");
      assert.deepEqual(hinted.pack.callees, ["src/billing/charge.ts"]);
      assert.equal(hinted.pack.files.length, 14);
      // gen-tail invariant matches full neighborhood (before cap)
      assert.deepEqual(
        hinted.pack.invariants.map((i) => i.id),
        ["gen-tail", "no-double-charge"],
      );

      // Without hints: 33 token-seeded files capped to 15
      const unhinted = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
      });
      assert.equal(unhinted.ok, true);
      if (!unhinted.ok) {
        return;
      }
      assert.equal(
        unhinted.pack.files.length + unhinted.pack.callees.length,
        15,
      );
      assert.equal(unhinted.pack.files[0], "src/billing/retry.ts");
      assert.equal(unhinted.pack.files[1], "src/billing/webhook.ts");
    });
  });

  it("6. includes patterns and invariants only when they overlap the full neighborhood", () => {
    withTempFixture((dir) => {
      fs.mkdirSync(path.join(dir, ".brain", "patterns"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".brain", "patterns", "charge-pattern.yaml"),
        [
          "id: charge-pattern",
          "statement: Route all charges through src/billing/charge.ts.",
          "exemplars:",
          "  - src/billing/charge.ts",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, ".brain", "patterns", "auth-pattern.yaml"),
        [
          "id: auth-pattern",
          "statement: Validate auth sessions through src/auth/session.ts.",
          "exemplars:",
          "  - src/auth/session.ts",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, ".brain", "invariants", "auth-only.yaml"),
        [
          "id: auth-only",
          "scope:",
          "  - src/auth/**",
          "statement: Auth sessions never accept empty tokens.",
          "test:",
          '  command: ["node", "--test"]',
          "severity: block",
          "",
        ].join("\n"),
        "utf8",
      );

      const res = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
        hints: ["src/billing/webhook.ts"],
      });
      assert.equal(res.ok, true);
      if (!res.ok) {
        return;
      }

      assert.deepEqual(res.pack.patterns, [
        {
          id: "charge-pattern",
          statement: "Route all charges through src/billing/charge.ts.",
        },
      ]);
      assert.deepEqual(res.pack.invariants, [
        {
          id: "no-double-charge",
          statement: "The same webhook event id never charges twice.",
        },
      ]);
    });
  });

  it("7. is deterministic across repeated calls", () => {
    withTempFixture((dir) => {
      const ctx1 = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
      });
      const ctx2 = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
      });
      assert.deepEqual(ctx1, ctx2);

      const ex1 = findExisting(dir, "retry a webhook without double charge");
      const ex2 = findExisting(dir, "retry a webhook without double charge");
      assert.deepEqual(ex1, ex2);
    });
  });

  it("8. updates the index automatically for new files and recovers after deleting index.sqlite", () => {
    withTempFixture((dir) => {
      buildIndex(dir);

      fs.writeFileSync(
        path.join(dir, "src", "billing", "reconcile.ts"),
        [
          "export function reconcileLedger(eventId: string): boolean {",
          "  return eventId.length > 0;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const ctx = getTaskContext(dir, {
        task: "reconcile ledger entries",
      });
      assert.equal(ctx.ok, true);
      if (ctx.ok) {
        assert.deepEqual(ctx.pack.files, ["src/billing/reconcile.ts"]);
        assert.deepEqual(ctx.pack.existing, [
          {
            name: "reconcileLedger",
            file: "src/billing/reconcile.ts",
            why: "name matches: ledger, reconcile; path matches: reconcile",
          },
        ]);
      }

      const found = findExisting(dir, "reconcile ledger entries");
      assert.deepEqual(found, {
        ok: true,
        matches: [
          {
            name: "reconcileLedger",
            file: "src/billing/reconcile.ts",
            why: "name matches: ledger, reconcile; path matches: reconcile",
          },
        ],
        message: EXISTING_FOUND_MESSAGE,
      });

      // Delete index.sqlite and confirm both functions rebuild and return identical results
      fs.rmSync(getIndexPath(dir));
      assert.equal(fs.existsSync(getIndexPath(dir)), false);

      assert.deepEqual(
        getTaskContext(dir, { task: "reconcile ledger entries" }),
        ctx,
      );
      assert.deepEqual(findExisting(dir, "reconcile ledger entries"), found);
    });
  });

  it("9. findExisting scores and orders matches deterministically, excludes non-exported/ignored files, caps at 5, and omits message when empty", () => {
    withTempFixture((dir) => {
      // Description: "retry a webhook without double charge"
      // Description tokens after 3+ char filter and stopwords ("a", "without"):
      //   ["retry", "webhook", "double", "charge"]
      // Fixture exported functions (excluding *.test.ts):
      //   1. charge (src/billing/charge.ts):
      //      name tokens ["charge"] -> 1 shared ("charge") => 2*1 = 2
      //      path tokens ["billing", "charge"] -> 1 shared ("charge") => +1
      //      total score = 3
      //   2. retry (src/billing/retry.ts):
      //      name tokens ["retry"] -> 1 shared ("retry") => 2*1 = 2
      //      path tokens ["billing", "retry"] -> 1 shared ("retry") => +1
      //      total score = 3
      //   3. handleBillingWebhook (src/billing/webhook.ts):
      //      name tokens ["handle", "billing", "webhook"] -> 1 shared ("webhook") => 2*1 = 2
      //      path tokens ["billing", "webhook"] -> 1 shared ("webhook") => +1
      //      total score = 3
      //   - getCharges / resetCharges: name token "charges" != "charge" (no stemming) => 0 name matches -> excluded
      //   - resetProcessedEvents / isSessionActive: 0 name matches -> excluded
      // Tie-break on equal score (3): file ascending (charge.ts < retry.ts < webhook.ts), then name ascending.
      const res = findExisting(dir, "retry a webhook without double charge");
      assert.deepEqual(res, {
        ok: true,
        matches: [
          {
            name: "charge",
            file: "src/billing/charge.ts",
            why: "name matches: charge; path matches: charge",
          },
          {
            name: "retry",
            file: "src/billing/retry.ts",
            why: "name matches: retry; path matches: retry",
          },
          {
            name: "handleBillingWebhook",
            file: "src/billing/webhook.ts",
            why: "name matches: webhook; path matches: webhook",
          },
        ],
        message:
          "These already exist. Call one instead of writing a new function.",
      });

      // No overlap -> matches: [] and no message key
      const empty = findExisting(dir, "translate marketing newsletter");
      assert.deepEqual(empty, { ok: true, matches: [] });
      assert.equal("message" in empty, false);

      // Non-exported matching function and exported function in *.test.ts are excluded; cap at 5
      fs.writeFileSync(
        path.join(dir, "src", "billing", "extra-retry.ts"),
        [
          "function internalRetryWebhookCharge(): void {}",
          "export function retryAlpha(): void { internalRetryWebhookCharge(); }",
          "export function retryBeta(): void {}",
          "export function retryGamma(): void {}",
          "export function retryDelta(): void {}",
          "",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "src", "billing", "retry.test.ts"),
        "export function retryWebhookChargeTestHelper(): void {}\n",
        "utf8",
      );

      const capped = findExisting(dir, "retry a webhook without double charge");
      assert.equal(capped.ok, true);
      if (!capped.ok) {
        return;
      }
      assert.equal(capped.matches.length, 5);
      assert.equal(
        capped.matches.some((m) => m.name === "internalRetryWebhookCharge"),
        false,
      );
      assert.equal(
        capped.matches.some((m) => m.file.endsWith(".test.ts")),
        false,
      );
      assert.equal(capped.message, EXISTING_FOUND_MESSAGE);
    });
  });

  it("10. returns config_invalid naming the file for a broken invariant or pattern file", () => {
    withTempFixture((dir) => {
      fs.writeFileSync(
        path.join(dir, ".brain", "invariants", "broken.yaml"),
        "id: broken\nscope: not-an-array\n",
        "utf8",
      );

      const res = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
      });
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.code, "config_invalid");
        assert.equal(
          res.error.includes(".brain/invariants/broken.yaml"),
          true,
          `Expected error to name broken invariant file, got: ${res.error}`,
        );
      }

      // Fix invariant, break a pattern file
      fs.rmSync(path.join(dir, ".brain", "invariants", "broken.yaml"));
      fs.mkdirSync(path.join(dir, ".brain", "patterns"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".brain", "patterns", "bad-pattern.yaml"),
        "id: bad-pattern\nstatement: Missing exemplars\n",
        "utf8",
      );

      const patRes = getTaskContext(dir, {
        task: "Make the billing webhook safe to retry.",
      });
      assert.equal(patRes.ok, false);
      if (!patRes.ok) {
        assert.equal(patRes.code, "config_invalid");
        assert.equal(
          patRes.error.includes(".brain/patterns/bad-pattern.yaml"),
          true,
          `Expected error to name broken pattern file, got: ${patRes.error}`,
        );
      }
    });
  });
});
