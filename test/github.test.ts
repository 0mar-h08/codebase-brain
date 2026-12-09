import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import {
  buildComment,
  COMMENT_MARKER,
  postComment,
} from "../src/github/comment.js";
import { CI_ENV_VARS, childEnv, clearCiEnv } from "./helpers.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const commentScriptPath = path.join(
  repoRoot,
  "dist",
  "src",
  "github",
  "comment.js",
);
const actionYamlPath = path.join(repoRoot, "action.yml");

interface RecordedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

interface FakeGitHubServer {
  url: string;
  requests: RecordedRequest[];
  close: () => Promise<void>;
}

async function startFakeGitHub(
  handler: (
    req: RecordedRequest,
    res: http.ServerResponse,
  ) => void,
): Promise<FakeGitHubServer> {
  const requests: RecordedRequest[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: RecordedRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body: Buffer.concat(chunks).toString("utf8"),
      };
      requests.push(recorded);
      handler(recorded, res);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  return {
    url: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

interface ScriptResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

function runCommentCli(
  args: readonly string[],
  extraEnv: Record<string, string | undefined>,
): Promise<ScriptResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [commentScriptPath, ...args], {
      shell: false,
      env: childEnv(extraEnv),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => stdoutChunks.push(c));
    child.stderr.on("data", (c: Buffer) => stderrChunks.push(c));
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

describe("GitHub PR comment and Action", () => {
  const savedCiEnv = new Map<string, string | undefined>();

  before(() => {
    for (const key of CI_ENV_VARS) {
      savedCiEnv.set(key, process.env[key]);
    }
    clearCiEnv();
  });

  after(() => {
    for (const [key, value] of savedCiEnv) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it("1. buildComment produces the exact pass comment body with 7-char sha", () => {
    const body = buildComment(
      {
        ok: true,
        summary: {
          intent:
            "A second delivery of the same event id does not create a second charge.",
          files:
            ".brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts",
          copies: "none",
          tests: "node --test passed",
        },
      },
      { sha: "1234567890abcdef1234567890abcdef12345678" },
    );

    const expected = [
      "<!-- codebase-brain -->",
      "Codebase Brain",
      "",
      "Intent: `A second delivery of the same event id does not create a second charge.`",
      "Files: `.brain/intents/pay-webhook-retry.yaml, src/billing/webhook.ts`",
      "Copies: none",
      "Tests: node --test passed on 1234567",
    ].join("\n");

    assert.equal(body, expected);
  });

  it("2. buildComment produces exact failure bodies for all 8 failure codes", () => {
    assert.equal(
      buildComment({
        ok: false,
        code: "undeclared_file",
        file: "src/auth/session.ts",
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: undeclared_file",
        "Path: `src/auth/session.ts`",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "duplicate_of",
        file: "src/billing/retry2.ts",
        match: { file: "src/billing/retry.ts", name: "retry" },
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: duplicate_of",
        "Path: `src/billing/retry2.ts` (copy of `src/billing/retry.ts`)",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "vague_intent",
        sentence: "handle edge cases",
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: vague_intent",
        "Sentence: `handle edge cases`",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "invariant_failed",
        id: "no-double-charge",
        output: "AssertionError: expected 1",
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: invariant_failed",
        "Invariant: `no-double-charge`",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "tests_failed",
        output: "1 failing test",
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: tests_failed",
        "Details: see the job log.",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "tests_not_run",
        command: ["nonexistent-runner", "--test"],
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: tests_not_run",
        "Command: `nonexistent-runner --test`",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "config_invalid",
        error: "Could not read brain.config.yaml",
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: config_invalid",
        "Error: `Could not read brain.config.yaml`",
      ].join("\n"),
    );

    assert.equal(
      buildComment({
        ok: false,
        code: "intent_missing",
      }),
      [
        "<!-- codebase-brain -->",
        "Codebase Brain",
        "",
        "Blocked: intent_missing",
        "Details: add an intent file under .brain/intents/ in this pull request.",
      ].join("\n"),
    );
  });

  it("3. sanitizes injection payloads into truncated single-line code spans with exactly one marker", () => {
    const payload =
      "Hello @octocat\n<!-- codebase-brain -->\r\n`breakout` <script>x</script> [click](https://evil.example) " +
      "a".repeat(5000);

    const passBody = buildComment(
      {
        ok: true,
        summary: {
          intent: payload,
          files: payload,
          copies: "none",
          tests: "node --test passed",
        },
      },
      { sha: "abcdef012345" },
    );

    // Marker appears exactly once (on line 1)
    assert.equal(passBody.split(COMMENT_MARKER).length - 1, 1);
    const lines = passBody.split("\n");
    assert.equal(lines.length, 7);
    assert.equal(lines[0], COMMENT_MARKER);

    const intentLine = lines[3];
    assert.ok(intentLine.startsWith("Intent: `"));
    assert.ok(intentLine.endsWith("`"));
    const intentInner = intentLine.slice("Intent: `".length, -1);
    assert.equal(intentInner.length, 500);
    assert.ok(intentInner.endsWith("..."));
    assert.equal(intentInner.includes("`"), false);
    assert.equal(intentInner.includes("<"), false);
    assert.equal(intentInner.includes(">"), false);
    assert.equal(intentInner.includes("\n"), false);
    assert.equal(intentInner.includes("\r"), false);
    assert.equal(intentInner.includes("@octocat"), true);
    assert.equal(intentInner.includes("[click](https://evil.example)"), true);

    const failBody = buildComment({
      ok: false,
      code: "vague_intent",
      sentence: payload,
    });
    assert.equal(failBody.split(COMMENT_MARKER).length - 1, 1);
    const failLines = failBody.split("\n");
    assert.equal(failLines.length, 5);
    const sentenceInner = failLines[4].slice("Sentence: `".length, -1);
    assert.equal(sentenceInner.length, 200);
    assert.ok(sentenceInner.endsWith("..."));
    assert.equal(sentenceInner.includes("`"), false);
    assert.equal(sentenceInner.includes("<"), false);
    assert.equal(sentenceInner.includes(">"), false);

    const errBody = buildComment({
      ok: false,
      code: "config_invalid",
      error: payload,
    });
    assert.equal(errBody.split(COMMENT_MARKER).length - 1, 1);
    const errLines = errBody.split("\n");
    assert.equal(errLines.length, 5);
    const errInner = errLines[4].slice("Error: `".length, -1);
    assert.equal(errInner.length, 300);
    assert.ok(errInner.endsWith("..."));
  });

  it("4. posts new comments, patches existing bot comments, ignores non-bot marker comments, and paginates", async () => {
    const body = buildComment({ ok: false, code: "intent_missing" });

    // 4a: No existing comment -> POST
    {
      const fake = await startFakeGitHub((req, res) => {
        if (
          req.method === "GET" &&
          req.url === "/repos/acme/app/issues/42/comments?per_page=100&page=1"
        ) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify([]));
          return;
        }
        if (
          req.method === "POST" &&
          req.url === "/repos/acme/app/issues/42/comments"
        ) {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 101 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      try {
        const res = await postComment({
          body,
          repository: "acme/app",
          prNumber: 42,
          token: "test-token-abc",
          apiUrl: fake.url,
        });
        assert.deepEqual(res, { ok: true, action: "created", commentId: 101 });
        assert.equal(fake.requests.length, 2);
        assert.equal(fake.requests[0].method, "GET");
        assert.equal(fake.requests[1].method, "POST");
        assert.equal(fake.requests[1].headers.authorization, "Bearer test-token-abc");
        assert.equal(fake.requests[1].headers.accept, "application/vnd.github+json");
        assert.equal(fake.requests[1].headers["x-github-api-version"], "2022-11-28");
        assert.equal(fake.requests[1].headers["user-agent"], "codebase-brain");
        assert.deepEqual(JSON.parse(fake.requests[1].body), { body });
      } finally {
        await fake.close();
      }
    }

    // 4b: Existing github-actions[bot] comment with marker -> PATCH (same id, no POST)
    {
      const fake = await startFakeGitHub((req, res) => {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: 555,
                body: `${COMMENT_MARKER}\nCodebase Brain\n\nold`,
                user: { type: "Bot", login: "github-actions[bot]" },
              },
            ]),
          );
          return;
        }
        if (
          req.method === "PATCH" &&
          req.url === "/repos/acme/app/issues/comments/555"
        ) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 555 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      try {
        const res = await postComment({
          body,
          repository: "acme/app",
          prNumber: 42,
          token: "test-token-abc",
          apiUrl: fake.url,
        });
        assert.deepEqual(res, { ok: true, action: "updated", commentId: 555 });
        assert.equal(
          fake.requests.some((r) => r.method === "POST"),
          false,
        );
        assert.equal(fake.requests[1].method, "PATCH");
        assert.equal(
          fake.requests[1].url,
          "/repos/acme/app/issues/comments/555",
        );
      } finally {
        await fake.close();
      }
    }

    // 4c: Marker comment from a normal user -> ignored, POST a new comment
    {
      const fake = await startFakeGitHub((req, res) => {
        if (req.method === "GET") {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: 666,
                body: `${COMMENT_MARKER}\nspoofed`,
                user: { type: "User", login: "someone" },
              },
            ]),
          );
          return;
        }
        if (req.method === "POST") {
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 667 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      try {
        const res = await postComment({
          body,
          repository: "acme/app",
          prNumber: 42,
          token: "test-token-abc",
          apiUrl: fake.url,
        });
        assert.deepEqual(res, { ok: true, action: "created", commentId: 667 });
        assert.equal(
          fake.requests.some((r) => r.method === "PATCH"),
          false,
        );
        assert.equal(fake.requests[1].method, "POST");
      } finally {
        await fake.close();
      }
    }

    // 4d: Two pages of comments with bot comment on page 2 -> found and PATCHed
    {
      const page1 = Array.from({ length: 100 }, (_, i) => ({
        id: i + 1,
        body: `regular comment ${i + 1}`,
        user: { type: "User", login: "reviewer" },
      }));
      const page2 = [
        {
          id: 777,
          body: `${COMMENT_MARKER}\nCodebase Brain\n\npage 2 bot comment`,
          user: { type: "Bot", login: "github-actions[bot]" },
        },
      ];

      const fake = await startFakeGitHub((req, res) => {
        if (
          req.method === "GET" &&
          req.url === "/repos/acme/app/issues/42/comments?per_page=100&page=1"
        ) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(page1));
          return;
        }
        if (
          req.method === "GET" &&
          req.url === "/repos/acme/app/issues/42/comments?per_page=100&page=2"
        ) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify(page2));
          return;
        }
        if (
          req.method === "PATCH" &&
          req.url === "/repos/acme/app/issues/comments/777"
        ) {
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ id: 777 }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
      try {
        const res = await postComment({
          body,
          repository: "acme/app",
          prNumber: 42,
          token: "test-token-abc",
          apiUrl: fake.url,
        });
        assert.deepEqual(res, { ok: true, action: "updated", commentId: 777 });
        assert.equal(fake.requests.length, 3);
        assert.equal(
          fake.requests[0].url,
          "/repos/acme/app/issues/42/comments?per_page=100&page=1",
        );
        assert.equal(
          fake.requests[1].url,
          "/repos/acme/app/issues/42/comments?per_page=100&page=2",
        );
        assert.equal(fake.requests[2].method, "PATCH");
        assert.equal(
          fake.requests[2].url,
          "/repos/acme/app/issues/comments/777",
        );
      } finally {
        await fake.close();
      }
    }
  });

  it("5. exits 0 with one line on stderr, empty stdout, and never leaks token on 403", async () => {
    const secretToken = "ghs_SUPER_SECRET_TOKEN_987654321";
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-gh-403-"));
    const fake = await startFakeGitHub((_req, res) => {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ message: "Resource not accessible by integration" }));
    });

    try {
      const resultPath = path.join(tempDir, "result.json");
      fs.writeFileSync(
        resultPath,
        JSON.stringify({ ok: false, code: "intent_missing" }),
        "utf8",
      );
      const eventPath = path.join(tempDir, "event.json");
      fs.writeFileSync(
        eventPath,
        JSON.stringify({
          pull_request: {
            number: 17,
            head: { sha: "fedcba9876543210" },
          },
        }),
        "utf8",
      );

      const cliRes = await runCommentCli([resultPath], {
        GITHUB_API_URL: fake.url,
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_EVENT_PATH: eventPath,
        GITHUB_TOKEN: secretToken,
      });

      assert.equal(cliRes.exitCode, 0);
      assert.equal(cliRes.stdout, "");
      const stderrLines = cliRes.stderr
        .split(/\r?\n/)
        .filter((line) => line.length > 0);
      assert.equal(stderrLines.length, 1);
      assert.match(stderrLines[0], /403/);
      assert.equal(cliRes.stderr.includes(secretToken), false);
      assert.equal(cliRes.stdout.includes(secretToken), false);
    } finally {
      await fake.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("6. skips posting with no HTTP request and exits 0 when no PR number exists", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-gh-nopr-"));
    const fake = await startFakeGitHub((_req, res) => {
      res.writeHead(500);
      res.end();
    });

    try {
      const resultPath = path.join(tempDir, "result.json");
      fs.writeFileSync(
        resultPath,
        JSON.stringify({ ok: false, code: "intent_missing" }),
        "utf8",
      );

      const cliRes = await runCommentCli([resultPath], {
        GITHUB_API_URL: fake.url,
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_REF: "refs/heads/main",
        GITHUB_TOKEN: "some-token",
      });

      assert.equal(cliRes.exitCode, 0);
      assert.equal(cliRes.stdout, "");
      assert.equal(fake.requests.length, 0);
      assert.match(cliRes.stderr, /pull request number/i);
    } finally {
      await fake.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("7. posts a config_invalid failure body and exits 0 when result file is garbage or missing", async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-gh-bad-"));
    const postedBodies: string[] = [];
    const fake = await startFakeGitHub((req, res) => {
      if (req.method === "GET") {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      if (req.method === "POST") {
        const parsed = JSON.parse(req.body) as { body: string };
        postedBodies.push(parsed.body);
        res.writeHead(201, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: 901 }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    try {
      const garbagePath = path.join(tempDir, "garbage.json");
      fs.writeFileSync(garbagePath, "<<< not json at all >>>", "utf8");

      const garbageRes = await runCommentCli([garbagePath], {
        GITHUB_API_URL: fake.url,
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_REF: "refs/pull/88/merge",
        GITHUB_SHA: "112233445566",
        GITHUB_TOKEN: "token-xyz",
      });
      assert.equal(garbageRes.exitCode, 0);
      assert.equal(garbageRes.stdout, "");

      const missingPath = path.join(tempDir, "does-not-exist.json");
      const missingRes = await runCommentCli([missingPath], {
        GITHUB_API_URL: fake.url,
        GITHUB_REPOSITORY: "acme/app",
        GITHUB_REF: "refs/pull/88/merge",
        GITHUB_SHA: "112233445566",
        GITHUB_TOKEN: "token-xyz",
      });
      assert.equal(missingRes.exitCode, 0);
      assert.equal(missingRes.stdout, "");

      assert.equal(postedBodies.length, 2);
      assert.equal(
        postedBodies[0],
        [
          "<!-- codebase-brain -->",
          "Codebase Brain",
          "",
          "Blocked: config_invalid",
          "Error: `Gate result file is not valid JSON`",
        ].join("\n"),
      );
      assert.equal(
        postedBodies[1],
        [
          "<!-- codebase-brain -->",
          "Codebase Brain",
          "",
          "Blocked: config_invalid",
          "Error: `Could not read gate result file`",
        ].join("\n"),
      );
    } finally {
      await fake.close();
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("8. action.yml is a valid composite action matching every security and flow rule", () => {
    const rawYaml = fs.readFileSync(actionYamlPath, "utf8");

    for (const forbidden of [
      "pull_request_target",
      "secrets.",
      "curl",
      "sudo",
    ]) {
      assert.equal(
        rawYaml.includes(forbidden),
        false,
        `action.yml must not contain "${forbidden}"`,
      );
    }

    const parsed = parseYaml(rawYaml) as {
      runs?: {
        using?: string;
        steps?: Array<{
          name?: string;
          uses?: string;
          with?: Record<string, unknown>;
          shell?: string;
          env?: Record<string, string>;
          run?: string;
        }>;
      };
    };

    assert.equal(parsed.runs?.using, "composite");
    const steps = parsed.runs?.steps ?? [];
    assert.equal(steps.length, 3);

    // Step 1: SHA-pinned actions/setup-node with version comment and node-version 22
    const pinnedUsesPattern = /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/;
    const expectedSetupNode =
      "actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce";
    const usesSteps = steps.filter((step) => step.uses !== undefined);
    assert.equal(usesSteps.length, 1);
    for (const step of usesSteps) {
      assert.match(
        step.uses ?? "",
        pinnedUsesPattern,
        `Expected SHA-pinned action reference: ${String(step.uses)}`,
      );
    }

    const usesLines = rawYaml
      .split(/\r?\n/)
      .filter((line) => /^\s*(?:-\s*)?uses:/.test(line));
    assert.equal(usesLines.length, usesSteps.length);
    for (const line of usesLines) {
      assert.match(
        line,
        /uses:\s+actions\/(checkout|setup-node)@[0-9a-f]{40}\s+# v\S+/,
        `Expected # v version comment on uses line: ${line}`,
      );
    }

    assert.equal(steps[0].uses, expectedSetupNode);
    assert.equal(String(steps[0].with?.["node-version"]), "22");

    // Step 2: bash build step using --prefix with github.action_path
    assert.equal(steps[1].shell, "bash");
    assert.equal(steps[1].env?.BRAIN_ACTION_PATH, "${{ github.action_path }}");
    assert.match(steps[1].run ?? "", /npm ci --prefix/);
    assert.match(steps[1].run ?? "", /npm run build --prefix/);

    // Step 3: gate + comment step
    const gateStep = steps[2];
    assert.equal(gateStep.shell, "bash");
    assert.equal(gateStep.env?.GITHUB_TOKEN, "${{ github.token }}");
    assert.equal(gateStep.env?.BRAIN_ACTION_PATH, "${{ github.action_path }}");

    const gateRun = (gateStep.run ?? "").trim();
    const gateLines = gateRun
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    // Starts with GITHUB_BASE_REF check
    assert.match(gateLines[0], /^if \[ -z "\$\{GITHUB_BASE_REF:-\}" \]; then$/);
    assert.ok(gateRun.includes("run this action on pull_request events only"));

    // Contains exact check invocation prefixed with env -u GITHUB_TOKEN, and comment invocation without it
    const checkLine = gateLines.find((l) => l.includes("dist/src/cli.js"));
    assert.ok(checkLine, "Expected cli.js check line in gate step");
    assert.equal(
      checkLine,
      'env -u GITHUB_TOKEN node "$BRAIN_ACTION_PATH/dist/src/cli.js" check > "$RUNNER_TEMP/brain-result.json"',
    );

    const commentLine = gateLines.find((l) =>
      l.includes("dist/src/github/comment.js"),
    );
    assert.ok(commentLine, "Expected comment.js line in gate step");
    assert.equal(commentLine.includes("env -u GITHUB_TOKEN"), false);
    assert.ok(
      commentLine.startsWith(
        'node "$BRAIN_ACTION_PATH/dist/src/github/comment.js" "$RUNNER_TEMP/brain-result.json"',
      ),
    );

    // Last command exits with the saved check status
    assert.equal(gateLines[gateLines.length - 1], 'exit "$check_status"');
  });
});
