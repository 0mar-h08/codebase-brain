import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  GATE_BLOCK_CODES,
  InvariantSchema,
  loadConfig,
} from "../src/config.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const fixtureRoot = path.join(repoRoot, "test", "fixtures", "billing-webhook");

describe("billing-webhook fixture", () => {
  it("has a valid brain.config.yaml and no-double-charge invariant", () => {
    const configResult = loadConfig(fixtureRoot);
    assert.equal(
      configResult.ok,
      true,
      configResult.ok ? undefined : configResult.error,
    );
    if (!configResult.ok) {
      return;
    }

    assert.equal(configResult.config.language, "typescript");
    assert.deepEqual(configResult.config.test.command, ["node", "--test"]);
    assert.equal(configResult.config.duplicate.block_at, 0.9);
    assert.deepEqual(configResult.config.duplicate.ignore, [
      "**/*.test.ts",
      "**/*.spec.ts",
    ]);
    assert.deepEqual(configResult.config.gate.block, [...GATE_BLOCK_CODES]);
    assert.deepEqual(configResult.config.scope.deny, ["src/auth/**"]);

    const invariantPath = path.join(
      fixtureRoot,
      ".brain",
      "invariants",
      "no-double-charge.yaml",
    );
    const invariantYaml = fs.readFileSync(invariantPath, "utf8");
    const invariantResult = InvariantSchema.safeParse(parseYaml(invariantYaml));
    assert.equal(invariantResult.success, true);
    if (!invariantResult.success) {
      return;
    }

    assert.equal(invariantResult.data.id, "no-double-charge");
    assert.deepEqual(invariantResult.data.scope, ["src/billing/**"]);
    assert.equal(
      invariantResult.data.statement,
      "The same webhook event id never charges twice.",
    );
    assert.deepEqual(invariantResult.data.test.command, [
      "node",
      "--test",
      "src/billing/webhook.test.ts",
    ]);
    assert.equal(invariantResult.data.severity, "block");
  });
});
