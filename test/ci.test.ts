import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");

const workflowPath = path.join(repoRoot, ".github", "workflows", "ci.yml");

interface WorkflowStep {
  uses?: unknown;
  with?: Record<string, unknown>;
  run?: unknown;
}

interface WorkflowJob {
  "timeout-minutes"?: unknown;
  strategy?: {
    "fail-fast"?: unknown;
    matrix?: {
      os?: unknown;
      node?: unknown;
    };
  };
  steps?: WorkflowStep[];
}

interface WorkflowDoc {
  on?: Record<string, unknown>;
  true?: Record<string, unknown>;
  permissions?: unknown;
  jobs?: Record<string, WorkflowJob>;
}

describe(".github/workflows/ci.yml", () => {
  const raw = fs.readFileSync(workflowPath, "utf8");
  const workflow = parseYaml(raw) as WorkflowDoc;

  it("triggers on push to master and pull_request only, with read-only contents permission", () => {
    assert.ok(workflow && typeof workflow === "object");

    const triggers =
      "on" in workflow ? workflow.on : workflow["true"];
    assert.ok(
      triggers && typeof triggers === "object",
      'Expected workflow "on" triggers object',
    );

    assert.deepEqual(Object.keys(triggers).sort(), ["pull_request", "push"]);
    assert.deepEqual(triggers.push, { branches: ["master"] });
    assert.equal(
      Object.prototype.hasOwnProperty.call(triggers, "pull_request"),
      true,
    );
    assert.equal(
      Object.prototype.hasOwnProperty.call(triggers, "pull_request_target"),
      false,
    );

    assert.deepEqual(workflow.permissions, { contents: "read" });
  });

  it("configures test job timeout, fail-fast, and OS/Node matrix", () => {
    const testJob = workflow.jobs?.test;
    assert.ok(testJob, "Expected jobs.test to be defined");

    assert.strictEqual(testJob["timeout-minutes"], 20);
    assert.strictEqual(testJob.strategy?.["fail-fast"], false);
    assert.deepEqual(testJob.strategy?.matrix?.os, [
      "ubuntu-latest",
      "windows-latest",
      "macos-latest",
    ]);
    assert.deepEqual(testJob.strategy?.matrix?.node, ["22.13.0", "22"]);
  });

  it("uses only checkout@v4 and setup-node@v4, disables persist-credentials, and runs npm ci then npm test", () => {
    const steps = workflow.jobs?.test?.steps;
    assert.ok(Array.isArray(steps), "Expected jobs.test.steps to be an array");

    const allowedUses = new Set([
      "actions/checkout@v4",
      "actions/setup-node@v4",
    ]);
    const usesSteps = steps.filter((step) => step.uses !== undefined);
    assert.ok(usesSteps.length > 0, "Expected at least one step with uses");
    for (const step of usesSteps) {
      assert.ok(
        typeof step.uses === "string" && allowedUses.has(step.uses),
        `Unexpected uses value: ${String(step.uses)}`,
      );
    }

    const checkoutSteps = steps.filter(
      (step) => step.uses === "actions/checkout@v4",
    );
    assert.equal(checkoutSteps.length, 1, "Expected one checkout step");
    assert.strictEqual(checkoutSteps[0].with?.["persist-credentials"], false);

    const runSteps = steps
      .filter((step) => step.run !== undefined)
      .map((step) => step.run);
    assert.deepEqual(runSteps, ["npm ci", "npm test"]);
  });

  it("contains no forbidden tokens in workflow text", () => {
    const forbidden = ["secrets.", "curl", "sudo", "pull_request_target"];
    for (const token of forbidden) {
      assert.equal(
        raw.toLowerCase().includes(token.toLowerCase()),
        false,
        `ci.yml must not contain "${token}"`,
      );
    }
  });
});
