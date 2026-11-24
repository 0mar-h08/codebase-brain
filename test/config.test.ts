import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { parse as parseYaml } from "yaml";
import {
  GATE_BLOCK_CODES,
  IdSchema,
  IntentSchema,
  InvariantSchema,
  loadConfig,
  normalizePath,
  parseConfigYaml,
  PatternSchema,
  SessionSchema,
  StampSchema,
} from "../src/config.js";

function withTempDir(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-config-test-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe("config loader and Zod schemas", () => {
  it("loads a valid full brain.config.yaml and normalizes paths", () => {
    withTempDir((dir) => {
      const yaml = [
        "language: typescript",
        "test:",
        '  command: ["npm", "test", "--", "billing/webhook"]',
        "duplicate:",
        "  block_at: 0.9",
        "  ignore:",
        "    - '**\\*.test.ts'",
        "    - './src\\generated\\**'",
        "gate:",
        "  block:",
        "    - vague_intent",
        "    - undeclared_file",
        "    - duplicate_of",
        "    - intent_missing",
        "    - invariant_failed",
        "    - tests_not_run",
        "    - tests_failed",
        "scope:",
        "  deny:",
        "    - 'src\\auth\\**'",
        "compiler:",
        "  tsconfig: '.\\tsconfig.build.json'",
      ].join("\n");

      fs.writeFileSync(path.join(dir, "brain.config.yaml"), yaml, "utf8");
      const result = loadConfig(dir);

      assert.equal(result.ok, true);
      if (!result.ok) {
        return;
      }

      assert.equal(result.config.language, "typescript");
      assert.deepEqual(result.config.test.command, [
        "npm",
        "test",
        "--",
        "billing/webhook",
      ]);
      assert.equal(result.config.duplicate.block_at, 0.9);
      assert.deepEqual(result.config.duplicate.ignore, [
        "**/*.test.ts",
        "src/generated/**",
      ]);
      assert.deepEqual(result.config.gate.block, [...GATE_BLOCK_CODES]);
      assert.deepEqual(result.config.scope.deny, ["src/auth/**"]);
      assert.equal(result.config.compiler.tsconfig, "tsconfig.build.json");
    });
  });

  it("applies defaults for optional scope, compiler, and duplicate.ignore", () => {
    const yaml = [
      "language: typescript",
      "test:",
      '  command: ["node", "--test"]',
      "duplicate:",
      "  block_at: 0.85",
      "gate:",
      "  block:",
      "    - vague_intent",
      "    - tests_failed",
    ].join("\n");

    const result = parseConfigYaml(yaml);
    assert.equal(result.ok, true);
    if (!result.ok) {
      return;
    }

    assert.deepEqual(result.config.duplicate.ignore, [
      "**/*.test.ts",
      "**/*.spec.ts",
    ]);
    assert.deepEqual(result.config.scope.deny, []);
    assert.equal(result.config.compiler.tsconfig, "tsconfig.json");
  });

  it("returns config_invalid when brain.config.yaml is missing", () => {
    withTempDir((dir) => {
      const result = loadConfig(dir);
      assert.equal(result.ok, false);
      if (!result.ok) {
        assert.equal(result.code, "config_invalid");
        assert.match(result.error, /brain\.config\.yaml/);
      }
    });
  });

  it("returns config_invalid on malformed YAML", () => {
    const result = parseConfigYaml("language: typescript\n  bad: [unclosed");
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "config_invalid");
      assert.match(result.error, /Invalid YAML/);
    }
  });

  it("rejects plain string test.command in brain.config.yaml", () => {
    const yaml = [
      "language: typescript",
      "test:",
      "  command: npm test -- billing/webhook",
      "duplicate:",
      "  block_at: 0.9",
      "gate:",
      "  block:",
      "    - tests_not_run",
    ].join("\n");

    const result = parseConfigYaml(yaml);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, "config_invalid");
      assert.match(result.error, /test\.command/);
    }
  });

  it("rejects non-typescript language, unknown gate codes, out-of-range block_at, and extra keys", () => {
    const nonTs = parseConfigYaml(
      [
        "language: python",
        "test:",
        '  command: ["pytest"]',
        "duplicate:",
        "  block_at: 0.9",
        "gate:",
        "  block: [tests_not_run]",
      ].join("\n"),
    );
    assert.equal(nonTs.ok, false);

    const badGateCode = parseConfigYaml(
      [
        "language: typescript",
        "test:",
        '  command: ["node", "--test"]',
        "duplicate:",
        "  block_at: 0.9",
        "gate:",
        "  block: [formatting_error]",
      ].join("\n"),
    );
    assert.equal(badGateCode.ok, false);

    const badBlockAt = parseConfigYaml(
      [
        "language: typescript",
        "test:",
        '  command: ["node", "--test"]',
        "duplicate:",
        "  block_at: 1.5",
        "gate:",
        "  block: [tests_not_run]",
      ].join("\n"),
    );
    assert.equal(badBlockAt.ok, false);

    const extraKey = parseConfigYaml(
      [
        "language: typescript",
        "test:",
        '  command: ["node", "--test"]',
        "duplicate:",
        "  block_at: 0.9",
        "gate:",
        "  block: [tests_not_run]",
        "extra_field: true",
      ].join("\n"),
    );
    assert.equal(extraKey.ok, false);
  });

  it("validates IntentSchema from YAML, normalizes scope paths, and rejects invalid status", () => {
    const validYaml = [
      "id: pay-webhook-retry",
      "scope:",
      "  - src\\billing\\webhook.ts",
      "must_be_true:",
      "  - A second delivery of the same event id does not create a second charge.",
      "must_remain_false:",
      "  - A new event id is ignored.",
      "linked_invariants:",
      "  - no-double-charge",
      "status: active",
    ].join("\n");

    const parsed = IntentSchema.safeParse(parseYaml(validYaml));
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.deepEqual(parsed.data.scope, ["src/billing/webhook.ts"]);
      assert.deepEqual(parsed.data.linked_invariants, ["no-double-charge"]);
    }

    const badStatus = IntentSchema.safeParse({
      id: "pay-webhook-retry",
      scope: ["src/billing/webhook.ts"],
      must_be_true: [
        "A second delivery of the same event id does not create a second charge.",
      ],
      must_remain_false: ["A new event id is ignored."],
      status: "draft",
    });
    assert.equal(badStatus.success, false);
  });

  it("validates InvariantSchema and rejects string test.command or non-block severity", () => {
    const validYaml = [
      "id: no-double-charge",
      "scope:",
      "  - src\\billing\\**",
      "statement: The same webhook event id never charges twice.",
      "test:",
      '  command: ["npm", "test", "--", "billing/webhook"]',
      "severity: block",
    ].join("\n");

    const parsed = InvariantSchema.safeParse(parseYaml(validYaml));
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.deepEqual(parsed.data.scope, ["src/billing/**"]);
      assert.deepEqual(parsed.data.test.command, [
        "npm",
        "test",
        "--",
        "billing/webhook",
      ]);
    }

    const stringCmd = InvariantSchema.safeParse({
      id: "no-double-charge",
      scope: ["src/billing/**"],
      statement: "The same webhook event id never charges twice.",
      test: { command: "npm test -- billing/webhook" },
      severity: "block",
    });
    assert.equal(stringCmd.success, false);

    const warnSeverity = InvariantSchema.safeParse({
      id: "no-double-charge",
      scope: ["src/billing/**"],
      statement: "The same webhook event id never charges twice.",
      test: { command: ["node", "--test"] },
      severity: "warn",
    });
    assert.equal(warnSeverity.success, false);
  });

  it("validates PatternSchema and normalizes exemplar paths", () => {
    const validYaml = [
      "id: errors",
      "statement: Throw typed errors from src/lib/errors.ts. Do not invent a new error class per feature.",
      "exemplars:",
      "  - ./src\\lib\\errors.ts",
    ].join("\n");

    const parsed = PatternSchema.safeParse(parseYaml(validYaml));
    assert.equal(parsed.success, true);
    if (parsed.success) {
      assert.deepEqual(parsed.data.exemplars, ["src/lib/errors.ts"]);
    }

    const emptyExemplars = PatternSchema.safeParse({
      id: "errors",
      statement: "Throw typed errors.",
      exemplars: [],
    });
    assert.equal(emptyExemplars.success, false);
  });

  it("validates SessionSchema and StampSchema with normalized paths", () => {
    const session = SessionSchema.safeParse({
      id: "pay-webhook-retry",
      declared_files: [
        "src\\billing\\webhook.ts",
        "src\\billing\\webhook.test.ts",
      ],
      intent_path: ".brain\\intents\\pay-webhook-retry.yaml",
      opened_at: "2026-11-24T00:00:00.000Z",
    });
    assert.equal(session.success, true);
    if (session.success) {
      assert.deepEqual(session.data.declared_files, [
        "src/billing/webhook.ts",
        "src/billing/webhook.test.ts",
      ]);
      assert.equal(
        session.data.intent_path,
        ".brain/intents/pay-webhook-retry.yaml",
      );
    }

    const stamp = StampSchema.safeParse({
      sha: "0123456789abcdef0123456789abcdef01234567",
      intent_id: "pay-webhook-retry",
      files: [
        "src\\billing\\webhook.ts",
        ".brain\\intents\\pay-webhook-retry.yaml",
      ],
      duplicates: [],
      tests: [
        {
          command: ["npm", "test", "--", "billing/webhook"],
          exit_code: 0,
          ran_at: "2026-11-24T00:00:00.000Z",
        },
      ],
      result: "pass",
    });
    assert.equal(stamp.success, true);
    if (stamp.success) {
      assert.deepEqual(stamp.data.files, [
        "src/billing/webhook.ts",
        ".brain/intents/pay-webhook-retry.yaml",
      ]);
    }

    const badStamp = StampSchema.safeParse({
      sha: "abc",
      intent_id: "pay-webhook-retry",
      files: [],
      duplicates: [],
      tests: [],
      result: "fail",
    });
    assert.equal(badStamp.success, false);
  });

  it("normalizes Windows backslashes, leading ./, duplicate slashes, and trailing slashes", () => {
    assert.equal(
      normalizePath(".\\src\\\\billing\\webhook.ts"),
      "src/billing/webhook.ts",
    );
    assert.equal(
      normalizePath("././.brain/intents/pay-webhook-retry.yaml"),
      ".brain/intents/pay-webhook-retry.yaml",
    );
    assert.equal(normalizePath("src/billing/"), "src/billing");
  });

  it("IdSchema accepts valid slugs and rejects unsafe ids across all schemas", () => {
    assert.equal(IdSchema.safeParse("pay-webhook-retry").success, true);

    const badIds = ["../x", "..\\x", "a/b", "A B", ""];
    for (const badId of badIds) {
      assert.equal(IdSchema.safeParse(badId).success, false, badId);

      assert.equal(
        IntentSchema.safeParse({
          id: badId,
          scope: ["src/billing/webhook.ts"],
          must_be_true: [
            "A second delivery of the same event id does not create a second charge.",
          ],
          must_remain_false: ["A new event id is ignored."],
          status: "active",
        }).success,
        false,
        `IntentSchema should reject ${badId}`,
      );

      assert.equal(
        InvariantSchema.safeParse({
          id: badId,
          scope: ["src/billing/**"],
          statement: "The same webhook event id never charges twice.",
          test: { command: ["node", "--test"] },
          severity: "block",
        }).success,
        false,
        `InvariantSchema should reject ${badId}`,
      );

      assert.equal(
        PatternSchema.safeParse({
          id: badId,
          statement: "Throw typed errors from src/lib/errors.ts.",
          exemplars: ["src/lib/errors.ts"],
        }).success,
        false,
        `PatternSchema should reject ${badId}`,
      );

      assert.equal(
        SessionSchema.safeParse({
          id: badId,
          declared_files: ["src/billing/webhook.ts"],
          intent_path: ".brain/intents/pay-webhook-retry.yaml",
          opened_at: "2026-11-24T00:00:00.000Z",
        }).success,
        false,
        `SessionSchema should reject ${badId}`,
      );

      assert.equal(
        StampSchema.safeParse({
          sha: "0123456789abcdef0123456789abcdef01234567",
          intent_id: badId,
          files: ["src/billing/webhook.ts"],
          duplicates: [],
          tests: [
            {
              command: ["node", "--test"],
              exit_code: 0,
              ran_at: "2026-11-24T00:00:00.000Z",
            },
          ],
          result: "pass",
        }).success,
        false,
        `StampSchema should reject ${badId}`,
      );
    }
  });
});