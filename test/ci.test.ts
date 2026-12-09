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
    assert.deepEqual(testJob.strategy?.matrix?.node, ["22.18.0", "22"]);
  });

  it("pins checkout and setup-node to commit SHAs with version comments, disables persist-credentials, and runs npm ci then npm test", () => {
    const steps = workflow.jobs?.test?.steps;
    assert.ok(Array.isArray(steps), "Expected jobs.test.steps to be an array");

    const pinnedUsesPattern = /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/;
    const expectedCheckout =
      "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1";
    const expectedSetupNode =
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
    const allowedUses = new Set([expectedCheckout, expectedSetupNode]);

    const usesSteps = steps.filter((step) => step.uses !== undefined);
    assert.ok(usesSteps.length > 0, "Expected at least one step with uses");
    for (const step of usesSteps) {
      assert.equal(
        typeof step.uses,
        "string",
        `Expected string uses value: ${String(step.uses)}`,
      );
      assert.match(
        step.uses as string,
        pinnedUsesPattern,
        `Expected SHA-pinned action reference: ${String(step.uses)}`,
      );
      assert.ok(
        allowedUses.has(step.uses as string),
        `Unexpected uses value: ${String(step.uses)}`,
      );
    }

    const usesLines = raw
      .split(/\r?\n/)
      .filter((line) => /^\s*(?:-\s*)?uses:/.test(line));
    assert.equal(
      usesLines.length,
      usesSteps.length,
      "Expected one raw uses: line per uses step",
    );
    for (const line of usesLines) {
      assert.match(
        line,
        /uses:\s+actions\/(checkout|setup-node)@[0-9a-f]{40}\s+# v\S+/,
        `Expected # v version comment on uses line: ${line}`,
      );
    }

    const checkoutSteps = steps.filter(
      (step) => step.uses === expectedCheckout,
    );
    assert.equal(checkoutSteps.length, 1, "Expected one checkout step");
    assert.strictEqual(checkoutSteps[0].with?.["persist-credentials"], false);

    const setupNodeSteps = steps.filter(
      (step) => step.uses === expectedSetupNode,
    );
    assert.equal(setupNodeSteps.length, 1, "Expected one setup-node step");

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
