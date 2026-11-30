import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { SessionSchema, StampSchema } from "../src/config.js";
import { getTaskContext } from "../src/context/pack.js";
import { runGate } from "../src/gate/run.js";
import { saveIntent } from "../src/intent/load.js";
import { declareIntent } from "../src/session.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const cliPath = path.join(repoRoot, "dist", "src", "cli.js");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "todo-app");

const INVARIANT_ID = "completed-stays-completed";
const INVARIANT_STATEMENT =
  "Once a task is marked completed, completing it again keeps its completedAt timestamp unchanged.";

const REAL_MUST_BE_TRUE = [
  "Calling completeTask twice on the same task keeps completedAt unchanged and returns changed false.",
];
const REAL_MUST_REMAIN_FALSE = [
  "Calling completeTask on an unknown task id creates a new completed task record.",
];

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
    path.join(os.tmpdir(), "brain-generality-test-"),
  );
  const repoDir = path.join(tempRoot, "todo-app");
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

function writeRealIntent(
  dir: string,
  scope: string[],
  id = "complete-task-idempotent",
): void {
  const saved = saveIntent(dir, {
    id,
    scope,
    must_be_true: REAL_MUST_BE_TRUE,
    must_remain_false: REAL_MUST_REMAIN_FALSE,
    linked_invariants: [INVARIANT_ID],
    status: "active",
  });
  assert.equal(saved.ok, true);
}

function editFixtureFile(
  filePath: string,
  transform: (original: string) => string,
): void {
  const original = fs.readFileSync(filePath, "utf8");
  const updated = transform(original);
  assert.notEqual(
    updated,
    original,
    `Expected setup edit to change ${filePath}`,
  );
  fs.writeFileSync(filePath, updated, "utf8");
  assert.notEqual(
    fs.readFileSync(filePath, "utf8"),
    original,
    `Expected file on disk to change for ${filePath}`,
  );
}

function makeSmallCompleteEdit(dir: string): void {
  editFixtureFile(
    path.join(dir, "src", "tasks", "complete.ts"),
    (original) => `${original}\n// verified idempotent task completion\n`,
  );
}

function makeFormatNearCopyCode(): string {
  return [
    'import type { TaskItem } from "./store.ts";',
    "",
    "export function renderTaskSummary(",
    "  entry: TaskItem,",
    "  withTime = true,",
    "): string {",
    '  const badge = entry.completed ? "[done]" : "[open]";',
    "  const heading = entry.title.trim();",
    "  const segments: string[] = [badge, entry.id, heading];",
    "  if (withTime && entry.completedAt !== undefined) {",
    "    const stampText = `ts=${String(entry.completedAt)}`;",
    "    segments.push(stampText);",
    "  }",
    '  let line = "";',
    "  for (let idx = 0; idx < segments.length; idx += 1) {",
    "    if (idx > 0) {",
    '      line += " ";',
    "    }",
    "    line += segments[idx];",
    "  }",
    "  void badge;",
    "  return line;",
    "}",
    "",
  ].join("\n");
}

describe("generality against todo-app fixture", () => {
  it("1. getTaskContext for 'Make completing a task idempotent.' names src/tasks/complete.ts and invariant completed-stays-completed", async () => {
    await withGitFixture(async (dir) => {
      const res = getTaskContext(dir, {
        task: "Make completing a task idempotent.",
      });

      assert.deepEqual(res, {
        ok: true,
        pack: {
          files: [
            "src/tasks/complete.ts",
            "src/tasks/format.ts",
            "src/tasks/store.ts",
          ],
          callees: [],
          existing: [
            {
              name: "completeTask",
              file: "src/tasks/complete.ts",
              why: "name matches: task",
            },
            {
              name: "formatTaskLine",
              file: "src/tasks/format.ts",
              why: "name matches: task",
            },
            {
              name: "addTask",
              file: "src/tasks/store.ts",
              why: "name matches: task",
            },
            {
              name: "getTask",
              file: "src/tasks/store.ts",
              why: "name matches: task",
            },
            {
              name: "saveTask",
              file: "src/tasks/store.ts",
              why: "name matches: task",
            },
          ],
          invariants: [
            {
              id: INVARIANT_ID,
              statement: INVARIANT_STATEMENT,
            },
          ],
          patterns: [],
          do_not_touch: ["src/notes/**"],
          test: { command: ["node", "--test"] },
        },
      });
    });
  });

  it("2. declareIntent rejects 'handle edge cases' and accepts two concrete sentences about tasks", async () => {
    await withGitFixture(async (dir) => {
      const rejected = await declareIntent(dir, {
        id: "vague-task-intent",
        scope: ["src/tasks/complete.ts"],
        must_be_true: ["handle edge cases"],
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });

      assert.deepEqual(rejected, {
        ok: false,
        code: "vague_intent",
        sentence: "handle edge cases",
      });
      assert.equal(
        fs.existsSync(
          path.join(dir, ".brain", "intents", "vague-task-intent.yaml"),
        ),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(dir, ".brain", "cache", "session.json")),
        false,
      );

      const accepted = await declareIntent(dir, {
        id: "complete-task-idempotent",
        scope: ["src/tasks/complete.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });

      assert.equal(accepted.ok, true);
      if (!accepted.ok) {
        return;
      }

      assert.deepEqual(accepted.intent, {
        id: "complete-task-idempotent",
        scope: ["src/tasks/complete.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
        linked_invariants: [INVARIANT_ID],
        status: "active",
      });
      assert.deepEqual(accepted.warnings, []);
      assert.equal(accepted.session.id, "complete-task-idempotent");
      assert.equal(
        accepted.session.intent_path,
        ".brain/intents/complete-task-idempotent.yaml",
      );
      assert.deepEqual(accepted.session.declared_files, [
        "src/tasks/complete.ts",
      ]);

      const intentPath = path.join(
        dir,
        ".brain",
        "intents",
        "complete-task-idempotent.yaml",
      );
      assert.equal(fs.existsSync(intentPath), true);
      assert.deepEqual(
        parseYaml(fs.readFileSync(intentPath, "utf8")),
        accepted.intent,
      );

      const sessionPath = path.join(dir, ".brain", "cache", "session.json");
      assert.equal(fs.existsSync(sessionPath), true);
      const parsedSession = SessionSchema.parse(
        JSON.parse(fs.readFileSync(sessionPath, "utf8")),
      );
      assert.deepEqual(parsedSession, accepted.session);
    });
  });

  it("3. a renamed near-copy of formatTaskLine in a new file fails with duplicate_of and the right paths", async () => {
    await withGitFixture(async (dir) => {
      const renderPath = path.join(dir, "src", "tasks", "render.ts");
      const renderCode = makeFormatNearCopyCode();
      assert.equal(fs.existsSync(renderPath), false);
      fs.writeFileSync(renderPath, renderCode, "utf8");
      assert.equal(fs.readFileSync(renderPath, "utf8"), renderCode);
      makeSmallCompleteEdit(dir);
      writeRealIntent(dir, ["src/tasks/render.ts", "src/tasks/complete.ts"]);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "duplicate_of",
        file: "src/tasks/render.ts",
        match: {
          file: "src/tasks/format.ts",
          name: "formatTaskLine",
        },
      });
    });
  });

  it("4. an edit to src/notes/notes.ts fails with undeclared_file", async () => {
    await withGitFixture(async (dir) => {
      writeRealIntent(dir, ["src/tasks/complete.ts"]);
      editFixtureFile(
        path.join(dir, "src", "notes", "notes.ts"),
        (original) => `${original}\n// unauthorized note edit\n`,
      );

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "undeclared_file",
        file: "src/notes/notes.ts",
      });
    });
  });

  it("5. an edit with no intent file fails with intent_missing", async () => {
    await withGitFixture(async (dir) => {
      makeSmallCompleteEdit(dir);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: false,
        code: "intent_missing",
      });
    });
  });

  it("6. a legitimate edit with declared intent passes with ok:true and writes a valid stamp", async () => {
    await withGitFixture(async (dir, headSha) => {
      const declared = await declareIntent(dir, {
        id: "complete-task-idempotent",
        scope: ["src/tasks/complete.ts"],
        must_be_true: REAL_MUST_BE_TRUE,
        must_remain_false: REAL_MUST_REMAIN_FALSE,
      });
      assert.equal(declared.ok, true);

      makeSmallCompleteEdit(dir);

      const result = await runGate(dir);
      assert.deepEqual(result, {
        ok: true,
        summary: {
          intent: REAL_MUST_BE_TRUE[0],
          files:
            ".brain/intents/complete-task-idempotent.yaml, src/tasks/complete.ts",
          copies: "none",
          tests: "node --test passed",
        },
      });

      const stampPath = path.join(
        dir,
        ".brain",
        "cache",
        "stamps",
        `${headSha}.json`,
      );
      assert.equal(fs.existsSync(stampPath), true);
      const parsed = StampSchema.safeParse(
        JSON.parse(fs.readFileSync(stampPath, "utf8")),
      );
      assert.equal(parsed.success, true);
      if (!parsed.success) {
        return;
      }

      assert.equal(parsed.data.sha, headSha);
      assert.equal(parsed.data.intent_id, "complete-task-idempotent");
      assert.deepEqual(parsed.data.files, [
        ".brain/intents/complete-task-idempotent.yaml",
        "src/tasks/complete.ts",
      ]);
      assert.deepEqual(parsed.data.duplicates, []);
      assert.equal(parsed.data.result, "pass");
      assert.deepEqual(
        parsed.data.tests.map((t) => ({
          command: t.command,
          exit_code: t.exit_code,
        })),
        [
          {
            command: ["node", "--test", "src/tasks/store.test.ts"],
            exit_code: 0,
          },
          {
            command: ["node", "--test"],
            exit_code: 0,
          },
        ],
      );
    });
  });

  it("7. a test command that cannot run fails with tests_not_run", async () => {
    await withGitFixture(
      async (dir) => {
        makeSmallCompleteEdit(dir);
        writeRealIntent(dir, ["src/tasks/complete.ts"]);

        const result = await runGate(dir);
        assert.deepEqual(result, {
          ok: false,
          code: "tests_not_run",
          command: ["definitely-not-a-real-program"],
        });
      },
      (dir) => {
        editFixtureFile(path.join(dir, "brain.config.yaml"), (cfg) =>
          cfg.replace(
            'command: ["node", "--test"]',
            'command: ["definitely-not-a-real-program"]',
          ),
        );
      },
    );
  });

  it("8. a broken invariant fails with invariant_failed and id completed-stays-completed", async () => {
    await withGitFixture(async (dir) => {
      writeRealIntent(dir, ["src/tasks/complete.ts"]);

      editFixtureFile(
        path.join(dir, "src", "tasks", "complete.ts"),
        (code) =>
          code.replace(
            /  if \(existing\.completed\) \{\r?\n    return \{ changed: false, task: existing \};\r?\n  \}\r?\n/,
            "",
          ),
      );

      const result = await runGate(dir);
      assert.equal(result.ok, false);
      if (!result.ok && result.code === "invariant_failed") {
        assert.equal(result.id, INVARIANT_ID);
        assert.ok(result.output.length > 0);
        assert.match(result.output, /not ok 1 - todo task store and completion/);
        assert.match(result.output, /# fail 1/);
      } else {
        assert.fail(
          `Expected invariant_failed, got ${JSON.stringify(result)}`,
        );
      }
    });
  });

  it("9. brain why src/tasks/store.ts prints the invariant statement", async () => {
    await withGitFixture(async (dir) => {
      const res = await runCli(dir, ["why", "src/tasks/store.ts"]);
      assert.equal(res.exitCode, 0);
      assert.equal(
        res.stdout,
        [
          "File: src/tasks/store.ts",
          "Invariants:",
          `  - ${INVARIANT_ID}: ${INVARIANT_STATEMENT}`,
          "    test: node --test src/tasks/store.test.ts",
          "",
        ].join("\n"),
      );
    });
  });
});
