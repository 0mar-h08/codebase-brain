import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BANNED_PHRASES, checkIntentSentences } from "../src/intent/vague.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "billing-webhook");

function withFixtureCopy(fn: (dir: string) => void): void {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-vague-test-"));
  const repoDir = path.join(tempRoot, "billing-webhook");
  fs.cpSync(fixtureSource, repoDir, { recursive: true });
  try {
    fn(repoDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

describe("vague intent check", () => {
  it('rejects "handle edge cases" and returns the failing sentence', () => {
    withFixtureCopy((dir) => {
      const result = checkIntentSentences(
        dir,
        ["src/billing/webhook.ts"],
        ["handle edge cases"],
      );
      assert.deepEqual(result, {
        ok: false,
        code: "vague_intent",
        sentence: "handle edge cases",
      });
    });
  });

  it("rejects all 9 banned phrases including case and trailing punctuation variants", () => {
    withFixtureCopy((dir) => {
      assert.equal(BANNED_PHRASES.length, 9);
      for (const phrase of BANNED_PHRASES) {
        assert.deepEqual(
          checkIntentSentences(dir, ["src/billing/webhook.ts"], [phrase]),
          {
            ok: false,
            code: "vague_intent",
            sentence: phrase,
          },
        );

        const decorated = `${phrase.toUpperCase()}!`;
        assert.deepEqual(
          checkIntentSentences(dir, ["src/billing/webhook.ts"], [decorated]),
          {
            ok: false,
            code: "vague_intent",
            sentence: decorated,
          },
        );
      }
    });
  });

  it("rejects a 5-word sentence and accepts a 6-word sentence with an anchor", () => {
    withFixtureCopy((dir) => {
      const fiveWords = "The webhook ignores repeated events.";
      assert.deepEqual(
        checkIntentSentences(dir, ["src/billing/webhook.ts"], [fiveWords]),
        {
          ok: false,
          code: "vague_intent",
          sentence: fiveWords,
        },
      );

      const sixWords = "The webhook ignores repeated event deliveries.";
      assert.deepEqual(
        checkIntentSentences(dir, ["src/billing/webhook.ts"], [sixWords]),
        { ok: true },
      );
    });
  });

  it("accepts both spec sentences with scope src/billing/webhook.ts in the fixture", () => {
    withFixtureCopy((dir) => {
      const mustBeTrue = [
        "A second delivery of the same event id does not create a second charge.",
      ];
      const mustRemainFalse = ["A new event id is ignored."];

      assert.deepEqual(
        checkIntentSentences(
          dir,
          ["src/billing/webhook.ts"],
          [...mustBeTrue, ...mustRemainFalse],
        ),
        { ok: true },
      );
    });
  });

  it("rejects a long sentence with no concrete anchor and reports the first failing sentence", () => {
    withFixtureCopy((dir) => {
      const anchorless =
        "This keeps everything running properly and smoothly forever";
      assert.deepEqual(
        checkIntentSentences(dir, ["src/billing/webhook.ts"], [anchorless]),
        {
          ok: false,
          code: "vague_intent",
          sentence: anchorless,
        },
      );

      assert.deepEqual(
        checkIntentSentences(
          dir,
          ["src/billing/webhook.ts"],
          [
            "A new event id is ignored.",
            anchorless,
            "handle edge cases",
          ],
        ),
        {
          ok: false,
          code: "vague_intent",
          sentence: anchorless,
        },
      );
    });
  });

  it("accepts sentences anchored by a number or a quoted literal", () => {
    withFixtureCopy((dir) => {
      assert.deepEqual(
        checkIntentSentences(
          dir,
          ["src/billing/webhook.ts"],
          ["The operation stops retrying after 3 failures."],
        ),
        { ok: true },
      );

      assert.deepEqual(
        checkIntentSentences(
          dir,
          ["src/billing/webhook.ts"],
          ['The handler never returns "skipped" on first delivery.'],
        ),
        { ok: true },
      );

      assert.deepEqual(
        checkIntentSentences(
          dir,
          ["src/billing/webhook.ts"],
          ["The handler never returns 'skipped' on first delivery."],
        ),
        { ok: true },
      );
    });
  });

  it("rejects sentences whose only identifier match is shorter than 3 characters", () => {
    withFixtureCopy((dir) => {
      const oneLetterOnly =
        "This keeps a T running properly and smoothly forever.";
      assert.deepEqual(
        checkIntentSentences(dir, ["src/billing/retry.ts"], [oneLetterOnly]),
        {
          ok: false,
          code: "vague_intent",
          sentence: oneLetterOnly,
        },
      );

      const twoLetterOnly =
        "This keeps an id running properly and smoothly forever.";
      assert.deepEqual(
        checkIntentSentences(dir, ["src/billing/webhook.ts"], [twoLetterOnly]),
        {
          ok: false,
          code: "vague_intent",
          sentence: twoLetterOnly,
        },
      );
    });
  });
});
