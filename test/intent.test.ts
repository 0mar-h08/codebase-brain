import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  loadIntents,
  loadInvariants,
  loadPatterns,
  saveIntent,
} from "../src/intent/load.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "billing-webhook");

function withFixtureCopy(fn: (dir: string) => void): void {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-intent-test-"));
  const repoDir = path.join(tempRoot, "billing-webhook");
  fs.cpSync(fixtureSource, repoDir, { recursive: true });
  try {
    fn(repoDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe("intent, invariant, and pattern load/save", () => {
  it("round-trips a saved intent with the two real sentences via saveIntent and loadIntents", () => {
    withFixtureCopy((dir) => {
      const intent = {
        id: "pay-webhook-retry",
        scope: ["src/billing/webhook.ts"],
        must_be_true: [
          "A second delivery of the same event id does not create a second charge.",
        ],
        must_remain_false: ["A new event id is ignored."],
        linked_invariants: ["no-double-charge"],
        status: "active" as const,
      };

      const saved = saveIntent(dir, intent);
      assert.deepEqual(saved, {
        ok: true,
        path: ".brain/intents/pay-webhook-retry.yaml",
        intent,
      });

      const filePath = path.join(
        dir,
        ".brain",
        "intents",
        "pay-webhook-retry.yaml",
      );
      assert.equal(fs.existsSync(filePath), true);

      const loaded = loadIntents(dir);
      assert.deepEqual(loaded, {
        ok: true,
        items: [intent],
      });
    });
  });

  it("reports invalid YAML, schema violations, and id/filename mismatches with the file name", () => {
    withFixtureCopy((dir) => {
      const intentsDir = path.join(dir, ".brain", "intents");
      fs.mkdirSync(intentsDir, { recursive: true });

      fs.writeFileSync(
        path.join(intentsDir, "broken.yaml"),
        "id: broken\nscope: [unclosed\n",
        "utf8",
      );
      const badYaml = loadIntents(dir);
      assert.equal(badYaml.ok, false);
      if (!badYaml.ok) {
        assert.equal(badYaml.file, ".brain/intents/broken.yaml");
        assert.match(badYaml.error, /Invalid YAML/);
      }

      fs.rmSync(path.join(intentsDir, "broken.yaml"));
      fs.writeFileSync(
        path.join(intentsDir, "wrong-name.yaml"),
        [
          "id: pay-webhook-retry",
          "scope:",
          "  - src/billing/webhook.ts",
          "must_be_true:",
          "  - A second delivery of the same event id does not create a second charge.",
          "must_remain_false:",
          "  - A new event id is ignored.",
          "status: active",
          "",
        ].join("\n"),
        "utf8",
      );
      const mismatch = loadIntents(dir);
      assert.equal(mismatch.ok, false);
      if (!mismatch.ok) {
        assert.equal(mismatch.file, ".brain/intents/wrong-name.yaml");
        assert.match(mismatch.error, /does not match filename/);
      }
    });
  });

  it("refuses a bad id in saveIntent without touching the disk", () => {
    withFixtureCopy((dir) => {
      const intentsDir = path.join(dir, ".brain", "intents");
      assert.equal(fs.existsSync(intentsDir), false);

      const badIds = ["../escape", "a/b", "Bad Id", ""];
      for (const badId of badIds) {
        const result = saveIntent(dir, {
          id: badId,
          scope: ["src/billing/webhook.ts"],
          must_be_true: [
            "A second delivery of the same event id does not create a second charge.",
          ],
          must_remain_false: ["A new event id is ignored."],
          status: "active",
        });

        assert.equal(result.ok, false);
        assert.equal(fs.existsSync(intentsDir), false);
        assert.equal(
          fs.existsSync(path.join(dir, ".brain", "escape.yaml")),
          false,
        );
      }
    });
  });

  it("loads the fixture no-double-charge invariant and handles patterns", () => {
    withFixtureCopy((dir) => {
      const invariants = loadInvariants(dir);
      assert.deepEqual(invariants, {
        ok: true,
        items: [
          {
            id: "no-double-charge",
            scope: ["src/billing/**"],
            statement: "The same webhook event id never charges twice.",
            test: {
              command: ["node", "--test", "src/billing/webhook.test.ts"],
            },
            severity: "block",
          },
        ],
      });

      assert.deepEqual(loadPatterns(dir), { ok: true, items: [] });

      const patternsDir = path.join(dir, ".brain", "patterns");
      fs.mkdirSync(patternsDir, { recursive: true });
      fs.writeFileSync(
        path.join(patternsDir, "retry-helper.yaml"),
        [
          "id: retry-helper",
          "statement: Reuse retry from src/billing/retry.ts instead of writing a new loop.",
          "exemplars:",
          "  - src/billing/retry.ts",
          "",
        ].join("\n"),
        "utf8",
      );

      assert.deepEqual(loadPatterns(dir), {
        ok: true,
        items: [
          {
            id: "retry-helper",
            statement:
              "Reuse retry from src/billing/retry.ts instead of writing a new loop.",
            exemplars: ["src/billing/retry.ts"],
          },
        ],
      });
    });
  });
});
