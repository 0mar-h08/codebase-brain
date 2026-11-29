import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  InvariantSchema,
  parseConfigYaml,
  PatternSchema,
} from "../src/config.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");

const readmePath = path.join(repoRoot, "README.md");
const specPath = path.join(repoRoot, "SPEC.md");

interface FencedBlock {
  lang: string;
  content: string;
}

function countWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed.split(/\s+/).length;
}

function extractFencedCodeBlocks(markdown: string): FencedBlock[] {
  const blocks: FencedBlock[] = [];
  const regex = /^```([^\r\n`]*)\r?\n([\s\S]*?)^```[ \t]*$/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(markdown)) !== null) {
    blocks.push({
      lang: match[1].trim().toLowerCase(),
      content: match[2],
    });
  }
  return blocks;
}

describe("README.md", () => {
  const readme = fs.readFileSync(readmePath, "utf8");
  const spec = fs.readFileSync(specPath, "utf8");
  const blocks = extractFencedCodeBlocks(readme);

  it("is shorter than SPEC.md and at most 1,800 words", () => {
    const readmeWords = countWords(readme);
    const specWords = countWords(spec);

    assert.ok(
      readmeWords < specWords,
      `Expected README (${readmeWords} words) to be shorter than SPEC.md (${specWords} words)`,
    );
    assert.ok(
      readmeWords <= 1800,
      `Expected README (${readmeWords} words) to be at most 1,800 words`,
    );
  });

  it("has valid brain.config.yaml, invariant, pattern, JSON, and GitHub Action workflow blocks", () => {
    const configBlock = blocks.find((b) =>
      b.content.includes("language: typescript"),
    );
    assert.ok(configBlock, 'Expected a fenced block containing "language: typescript"');
    const configResult = parseConfigYaml(configBlock.content);
    assert.equal(
      configResult.ok,
      true,
      `Config example failed validation: ${configResult.ok ? "" : configResult.error}`,
    );

    const invariantBlock = blocks.find((b) =>
      b.content.includes("severity: block"),
    );
    assert.ok(invariantBlock, 'Expected a fenced block containing "severity: block"');
    const invariantParsed = InvariantSchema.safeParse(
      parseYaml(invariantBlock.content),
    );
    assert.equal(
      invariantParsed.success,
      true,
      `Invariant example failed validation: ${invariantParsed.success ? "" : invariantParsed.error.message}`,
    );

    const patternBlock = blocks.find((b) => b.content.includes("exemplars:"));
    assert.ok(patternBlock, 'Expected a fenced block containing "exemplars:"');
    const patternParsed = PatternSchema.safeParse(
      parseYaml(patternBlock.content),
    );
    assert.equal(
      patternParsed.success,
      true,
      `Pattern example failed validation: ${patternParsed.success ? "" : patternParsed.error.message}`,
    );

    const jsonBlocks = blocks.filter((b) => b.lang === "json");
    assert.ok(jsonBlocks.length >= 2, "Expected JSON config blocks for Claude Code and Cursor");
    for (const block of jsonBlocks) {
      assert.doesNotThrow(
        () => JSON.parse(block.content),
        `Invalid JSON block:\n${block.content}`,
      );
    }

    const workflowBlock = blocks.find(
      (b) =>
        (b.lang === "yaml" || b.lang === "yml") &&
        b.content.includes("jobs:"),
    );
    assert.ok(workflowBlock, "Expected a YAML GitHub Actions workflow block");
    const parsedWorkflow = parseYaml(workflowBlock.content) as Record<
      string,
      unknown
    >;
    assert.equal(typeof parsedWorkflow, "object");
    assert.notEqual(parsedWorkflow, null);
    assert.ok(
      workflowBlock.content.includes("fetch-depth: 0"),
      'Workflow block must contain "fetch-depth: 0"',
    );
    assert.ok(
      workflowBlock.content.includes("pull_request"),
      'Workflow block must contain "pull_request"',
    );
    assert.equal(
      workflowBlock.content.includes("pull_request_target"),
      false,
      'Workflow block must NOT contain "pull_request_target"',
    );
  });

  it("documents .brain/cache/, all six MCP tools, all five CLI commands, and all ten codes", () => {
    const lines = readme.split(/\r?\n/);
    assert.ok(
      lines.includes(".brain/cache/"),
      'README must contain the exact line ".brain/cache/"',
    );

    const tools = [
      "get_task_context",
      "find_existing",
      "declare_intent",
      "widen_scope",
      "record_write",
      "request_done",
    ];
    for (const tool of tools) {
      assert.ok(readme.includes(tool), `README must mention MCP tool "${tool}"`);
    }

    const commands = ["index", "status", "why", "check", "mcp"];
    for (const cmd of commands) {
      assert.ok(
        readme.includes(`brain ${cmd}`),
        `README must document CLI command "brain ${cmd}"`,
      );
    }

    const codes = [
      "config_invalid",
      "intent_missing",
      "vague_intent",
      "undeclared_file",
      "duplicate_of",
      "invariant_failed",
      "tests_failed",
      "tests_not_run",
      "widen_refused",
      "no_context",
    ];
    for (const code of codes) {
      assert.ok(readme.includes(code), `README must document code "${code}"`);
    }
  });

  it("contains no placeholder or npm-install strings", () => {
    const forbidden = [
      "TODO",
      "TBD",
      "lorem",
      "npm install -g codebase-brain",
      "npx codebase-brain",
    ];

    for (const term of forbidden) {
      assert.equal(
        readme.toLowerCase().includes(term.toLowerCase()),
        false,
        `README must not contain "${term}"`,
      );
    }
  });
});
