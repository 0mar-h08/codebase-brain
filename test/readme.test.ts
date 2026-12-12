import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  IntentSchema,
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
const referencePath = path.join(repoRoot, "docs", "REFERENCE.md");
const specPath = path.join(repoRoot, "SPEC.md");
const licensePath = path.join(repoRoot, "LICENSE");
const ciWorkflowPath = path.join(repoRoot, ".github", "workflows", "ci.yml");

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

function countLines(text: string): number {
  const normalized = text.replace(/\r\n/g, "\n");
  const withoutTrailing = normalized.endsWith("\n")
    ? normalized.slice(0, -1)
    : normalized;
  if (withoutTrailing.length === 0) {
    return 0;
  }
  return withoutTrailing.split("\n").length;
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

describe("README.md and docs/REFERENCE.md", () => {
  const readme = fs.readFileSync(readmePath, "utf8");
  const spec = fs.readFileSync(specPath, "utf8");
  assert.equal(
    fs.existsSync(referencePath),
    true,
    "docs/REFERENCE.md must exist",
  );
  const reference = fs.readFileSync(referencePath, "utf8");

  const readmeBlocks = extractFencedCodeBlocks(readme);
  const referenceBlocks = extractFencedCodeBlocks(reference);

  it("README.md is at most 140 lines, at most 1000 words, shorter than SPEC.md, and links to docs/REFERENCE.md", () => {
    const readmeLines = countLines(readme);
    const readmeWords = countWords(readme);
    const specWords = countWords(spec);

    assert.ok(
      readmeLines <= 140,
      `Expected README (${readmeLines} lines) to be at most 140 lines`,
    );
    assert.ok(
      readmeWords <= 1000,
      `Expected README (${readmeWords} words) to be at most 1000 words`,
    );
    assert.ok(
      readmeWords < specWords,
      `Expected README (${readmeWords} words) to be shorter than SPEC.md (${specWords} words)`,
    );
    assert.ok(
      readme.includes("docs/REFERENCE.md"),
      "README.md must link to docs/REFERENCE.md",
    );
  });

  it("validates config, invariant, pattern, JSON, and workflow fenced blocks across README.md and docs/REFERENCE.md", () => {
    const readmeConfigBlock = readmeBlocks.find((b) =>
      b.content.includes("language: typescript"),
    );
    assert.ok(
      readmeConfigBlock,
      'Expected a fenced block in README.md containing "language: typescript"',
    );
    const readmeConfigRes = parseConfigYaml(readmeConfigBlock.content);
    assert.equal(
      readmeConfigRes.ok,
      true,
      `README config example failed validation: ${readmeConfigRes.ok ? "" : readmeConfigRes.error}`,
    );

    const refConfigBlock = referenceBlocks.find((b) =>
      b.content.includes("language: typescript"),
    );
    if (refConfigBlock) {
      const refConfigRes = parseConfigYaml(refConfigBlock.content);
      assert.equal(
        refConfigRes.ok,
        true,
        `REFERENCE config example failed validation: ${refConfigRes.ok ? "" : refConfigRes.error}`,
      );
    }

    const invariantBlock = readmeBlocks.find((b) =>
      b.content.includes("severity: block"),
    );
    assert.ok(
      invariantBlock,
      'Expected a fenced block in README.md containing "severity: block"',
    );
    const invariantParsed = InvariantSchema.safeParse(
      parseYaml(invariantBlock.content),
    );
    assert.equal(
      invariantParsed.success,
      true,
      `Invariant example failed validation: ${invariantParsed.success ? "" : invariantParsed.error.message}`,
    );

    const patternBlock = referenceBlocks.find((b) =>
      b.content.includes("exemplars:"),
    );
    assert.ok(
      patternBlock,
      'Expected a fenced block in docs/REFERENCE.md containing "exemplars:"',
    );
    const patternParsed = PatternSchema.safeParse(
      parseYaml(patternBlock.content),
    );
    assert.equal(
      patternParsed.success,
      true,
      `Pattern example failed validation: ${patternParsed.success ? "" : patternParsed.error.message}`,
    );

    const intentBlock = referenceBlocks.find(
      (b) =>
        (b.lang === "yaml" || b.lang === "yml") &&
        b.content.includes("must_be_true:"),
    );
    assert.ok(
      intentBlock,
      'Expected a YAML intent example block in docs/REFERENCE.md containing "must_be_true:"',
    );
    const intentParsed = IntentSchema.safeParse(parseYaml(intentBlock.content));
    assert.equal(
      intentParsed.success,
      true,
      `Intent example failed validation: ${intentParsed.success ? "" : intentParsed.error.message}`,
    );

    const allJsonBlocks = [
      ...readmeBlocks.filter((b) => b.lang === "json"),
      ...referenceBlocks.filter((b) => b.lang === "json"),
    ];
    assert.ok(
      allJsonBlocks.length >= 2,
      "Expected JSON blocks in README.md and docs/REFERENCE.md",
    );
    for (const block of allJsonBlocks) {
      assert.doesNotThrow(
        () => JSON.parse(block.content),
        `Invalid JSON block:\n${block.content}`,
      );
    }

    const workflowBlock = readmeBlocks.find(
      (b) =>
        (b.lang === "yaml" || b.lang === "yml") &&
        b.content.includes("jobs:"),
    );
    assert.ok(workflowBlock, "Expected a YAML GitHub Actions workflow block in README.md");
    const parsedWorkflow = parseYaml(workflowBlock.content) as Record<
      string,
      unknown
    >;
    assert.equal(typeof parsedWorkflow, "object");
    assert.notEqual(parsedWorkflow, null);
    assert.ok(
      workflowBlock.content.includes("persist-credentials: false"),
      'Workflow block must contain "persist-credentials: false"',
    );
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

    const ciWorkflow = fs.readFileSync(ciWorkflowPath, "utf8");
    const ciCheckoutLine = ciWorkflow
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.includes("actions/checkout"));
    assert.ok(
      ciCheckoutLine,
      "Expected an actions/checkout line in .github/workflows/ci.yml",
    );
    const readmeCheckoutLine = workflowBlock.content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.includes("actions/checkout"));
    assert.equal(
      readmeCheckoutLine,
      ciCheckoutLine,
      "README workflow actions/checkout line must equal the one in .github/workflows/ci.yml",
    );
  });

  it("documents .brain/cache/ in README.md and all tools, commands, and codes across README.md + docs/REFERENCE.md", () => {
    const readmeLines = readme.split(/\r?\n/);
    assert.ok(
      readmeLines.includes(".brain/cache/"),
      'README.md must contain the exact line ".brain/cache/"',
    );

    const combined = `${readme}\n${reference}`;

    const tools = [
      "get_task_context",
      "find_existing",
      "declare_intent",
      "widen_scope",
      "record_write",
      "request_done",
    ];
    for (const tool of tools) {
      assert.ok(
        combined.includes(tool),
        `README.md + docs/REFERENCE.md must mention MCP tool "${tool}"`,
      );
    }

    const commands = ["index", "status", "why", "check", "mcp"];
    for (const cmd of commands) {
      assert.ok(
        combined.includes(`brain ${cmd}`),
        `README.md + docs/REFERENCE.md must document CLI command "brain ${cmd}"`,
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
      assert.ok(
        combined.includes(code),
        `README.md + docs/REFERENCE.md must document code "${code}"`,
      );
    }

    const tellIndex = readme.indexOf("Tell your agent");
    assert.ok(
      tellIndex >= 0,
      'README.md must contain a "Tell your agent" block',
    );
    const tellBlocks = extractFencedCodeBlocks(readme.slice(tellIndex));
    assert.ok(
      tellBlocks.length >= 1,
      'Expected a fenced block under "Tell your agent" in README.md',
    );
    const tellBlock = tellBlocks[0].content;
    for (const requiredTool of [
      "get_task_context",
      "declare_intent",
      "record_write",
      "request_done",
    ]) {
      assert.ok(
        tellBlock.includes(requiredTool),
        `README.md "Tell your agent" block must mention "${requiredTool}"`,
      );
    }

    assert.ok(
      readme.includes("Rulesets"),
      'README.md must contain the word "Rulesets"',
    );
    assert.ok(
      reference.includes("Path matches scope.deny"),
      'docs/REFERENCE.md must contain "Path matches scope.deny"',
    );

    const requiredReadmeStrings = [
      "tsconfig.json",
      "exits non-zero",
      "admin rights",
      "alias brain=",
      "function brain",
      "dry run",
      "straight to your default branch",
      "every file you changed",
      "quoted literal",
      "bypass list",
      '"cwd"',
      "timeoutSeconds",
      "list the tools",
      "not that they are true",
      ".github/workflows/codebase-brain.yml",
      "persist-credentials: false",
      "fetch-depth: 0",
      "codebase-brain@v1.0.0",
    ];
    for (const required of requiredReadmeStrings) {
      assert.ok(
        readme.includes(required),
        `README.md must contain ${JSON.stringify(required)}`,
      );
    }

    const forbiddenReadmeStrings = [
      "actions/checkout@v4",
      "plati",
      "C:/Users",
      "C:\\Users",
    ];
    for (const forbidden of forbiddenReadmeStrings) {
      assert.equal(
        readme.includes(forbidden),
        false,
        `README.md must NOT contain ${JSON.stringify(forbidden)}`,
      );
    }
  });

  it("contains no placeholder or npm-install strings in README.md or docs/REFERENCE.md", () => {
    const forbidden = [
      "TODO",
      "TBD",
      "lorem",
      "npm install -g codebase-brain",
      "npx codebase-brain",
    ];

    for (const [label, text] of [
      ["README.md", readme],
      ["docs/REFERENCE.md", reference],
    ] as const) {
      for (const term of forbidden) {
        assert.equal(
          text.toLowerCase().includes(term.toLowerCase()),
          false,
          `${label} must not contain "${term}"`,
        );
      }
    }
  });

  it("contains no Windows or macOS home-directory paths in README.md or docs/REFERENCE.md", () => {
    const homeDirPattern = /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)/i;

    for (const [label, text] of [
      ["README.md", readme],
      ["docs/REFERENCE.md", reference],
    ] as const) {
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        assert.equal(
          homeDirPattern.test(lines[i]),
          false,
          `${label}:${i + 1} must not contain a home-directory path: ${lines[i]}`,
        );
      }
    }
  });

  it("includes an MIT LICENSE file with the expected copyright line", () => {
    assert.equal(fs.existsSync(licensePath), true, "LICENSE must exist");
    const license = fs.readFileSync(licensePath, "utf8");
    assert.ok(
      license.startsWith("MIT License"),
      'LICENSE must begin with "MIT License"',
    );
    assert.ok(
      license.includes("Copyright (c) 2026 0mar-h08"),
      'LICENSE must contain "Copyright (c) 2026 0mar-h08"',
    );
  });
});
