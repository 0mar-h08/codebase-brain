import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import {
  type FunctionLikeNode,
  normalizeFunction,
} from "../src/dupes/normalize.js";
import {
  deserializeTokens,
  type DuplicateFunctionInfo,
  findDuplicate,
  jaccard,
  multisetSize,
  tokenizeNormalized,
} from "../src/dupes/score.js";
import { matchesGlob } from "../src/glob.js";
import { buildIndex, getIndexPath } from "../src/index/build.js";
import { allFunctions } from "../src/index/query.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "billing-webhook");

function withFixtureCopy(fn: (dir: string) => void): void {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-dupes-test-"));
  const repoDir = path.join(tempRoot, "billing-webhook");
  fs.cpSync(fixtureSource, repoDir, { recursive: true });
  try {
    fn(repoDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function parseFirstFunction(
  code: string,
  fileName = "snippet.ts",
): { node: FunctionLikeNode; sourceFile: ts.SourceFile } {
  const sourceFile = ts.createSourceFile(
    fileName,
    code,
    ts.ScriptTarget.Latest,
    false,
  );
  let found: FunctionLikeNode | undefined;

  const visit = (node: ts.Node): void => {
    if (found) {
      return;
    }
    if (
      (ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node)) &&
      node.body
    ) {
      found = node;
      return;
    }
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      found = node;
      return;
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  if (!found) {
    throw new Error(`No function found in ${fileName}`);
  }
  return { node: found, sourceFile };
}

function normalizeCode(
  file: string,
  name: string,
  code: string,
): DuplicateFunctionInfo & { normalized: string } {
  const { node, sourceFile } = parseFirstFunction(code, file);
  const norm = normalizeFunction(node, sourceFile);
  return {
    file,
    name,
    hash: norm.hash,
    tokens: norm.tokens,
    normalized: norm.normalized,
  };
}

describe("glob matching", () => {
  it("supports **, *, and ? with forward slashes", () => {
    assert.equal(matchesGlob("src/billing/webhook.test.ts", "**/*.test.ts"), true);
    assert.equal(matchesGlob("webhook.test.ts", "**/*.test.ts"), true);
    assert.equal(matchesGlob("src/billing/webhook.ts", "**/*.test.ts"), false);

    assert.equal(matchesGlob("src/billing/retry.ts", "src/billing/**"), true);
    assert.equal(
      matchesGlob("src/billing/deep/nested/file.ts", "src/billing/**"),
      true,
    );
    assert.equal(
      matchesGlob("src/billing-other/retry.ts", "src/billing/**"),
      false,
    );

    assert.equal(matchesGlob("src/retry.ts", "src/**/retry.ts"), true);
    assert.equal(matchesGlob("src/billing/retry.ts", "src/**/retry.ts"), true);
    assert.equal(
      matchesGlob("src/a/b/c/retry.ts", "src/**/retry.ts"),
      true,
    );

    assert.equal(matchesGlob("src/index.ts", "src/*.ts"), true);
    assert.equal(matchesGlob("src/billing/retry.ts", "src/*.ts"), false);

    assert.equal(matchesGlob("src/a.ts", "src/?.ts"), true);
    assert.equal(matchesGlob("src/ab.ts", "src/?.ts"), false);
    assert.equal(matchesGlob("src//.ts", "src/?.ts"), false);
  });

  it("handles exact edge cases for **, *, ?, and literal dots", () => {
    assert.equal(matchesGlob("src/auth/session.ts", "src/auth/**"), true);
    assert.equal(matchesGlob("src/auth/a/b.ts", "src/auth/**"), true);
    assert.equal(matchesGlob("src/authx/a.ts", "src/auth/**"), false);

    assert.equal(matchesGlob("a.test.ts", "**/*.test.ts"), true);
    assert.equal(matchesGlob("src/a/b.test.ts", "**/*.test.ts"), true);
    assert.equal(matchesGlob("src/a/b.ts", "**/*.test.ts"), false);
    assert.equal(matchesGlob("a.test.tsx", "**/*.test.ts"), false);

    assert.equal(matchesGlob("src/billing/retry.ts", "src/billing/*.ts"), true);
    assert.equal(
      matchesGlob("src/billing/x/retry.ts", "src/billing/*.ts"),
      false,
    );

    assert.equal(matchesGlob("ab.ts", "a?.ts"), true);
    assert.equal(matchesGlob("a.ts", "a?.ts"), false);
    assert.equal(matchesGlob("abc.ts", "a?.ts"), false);

    assert.equal(matchesGlob("a.ts", "a.ts"), true);
    assert.equal(matchesGlob("axts", "a.ts"), false);
  });
});

describe("duplicate normalization and scoring", () => {
  it("computes exact Jaccard fractions on hand-built multisets", () => {
    assert.equal(jaccard({ a: 2, b: 1 }, { a: 1, b: 1, c: 1 }), 2 / 4);
    assert.equal(jaccard({ a: 3, b: 2 }, { a: 1, b: 2, c: 2 }), 3 / 7);
    assert.equal(jaccard({ x: 3, y: 2 }, { x: 3, y: 2 }), 1);
    assert.equal(jaccard({ a: 2 }, { b: 3 }), 0);
    assert.equal(jaccard({}, {}), 0);
  });

  it("matches a renamed, reformatted, commented copy of fixture retry by exact hash and flags a near-copy by overlap", () => {
    const retryCode = fs.readFileSync(
      path.join(fixtureSource, "src", "billing", "retry.ts"),
      "utf8",
    );
    const originalRetry = normalizeCode(
      "src/billing/retry.ts",
      "retry",
      retryCode,
    );

    assert.equal(
      originalRetry.normalized,
      "{ let p2 : unknown ; for ( let p3 = $NUM ; p3 <= p1 ; p3 += $NUM ) { try { return await p0 ( ) ; } catch ( p4 ) { p2 = p4 ; } } throw p2 ; }",
    );
    assert.equal(multisetSize(originalRetry.tokens), 46);
    assert.equal(tokenizeNormalized(originalRetry.normalized).length, 46);

    const renamedCopyCode = `
      // Leading comment about retrying
      export async function executeWithAttempts<T>(
        fn: () => Promise<T>,
        limit = 99,
      ): Promise<T> {
        /* track last failure */
        let err: unknown;
        for (let i = 10; i <= limit; i += 2) {
          try { return await fn(); } catch (caught) { err = caught; /* save */ }
        }
        throw err;
      }
    `;
    const renamedCopy = normalizeCode(
      "src/billing/webhook.ts",
      "executeWithAttempts",
      renamedCopyCode,
    );

    assert.equal(renamedCopy.normalized, originalRetry.normalized);
    assert.equal(renamedCopy.hash, originalRetry.hash);

    const hashMatch = findDuplicate(renamedCopy, [originalRetry], {
      blockAt: 0.9,
      ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
    });
    assert.deepEqual(hashMatch, {
      file: "src/billing/retry.ts",
      name: "retry",
      score: 1,
      reason: "hash",
    });

    // Original retry has 46 tokens.
    // Adding `console.warn("retry failed");` adds 7 tokens:
    //   console, ., $PROP, (, $STR, ), ;
    // Every original token is still present, so:
    //   intersection (sum of mins) = 46
    //   union (sum of maxes) = 46 + 7 = 53
    //   exact Jaccard score = 46 / 53
    const nearCopyCode = `
      export async function retryWithLog<T>(
        fn: () => Promise<T>,
        limit = 5,
      ): Promise<T> {
        let err: unknown;
        for (let i = 1; i <= limit; i += 1) {
          try {
            return await fn();
          } catch (caught) {
            err = caught;
          }
        }
        console.warn("retry failed");
        throw err;
      }
    `;
    const nearCopy = normalizeCode(
      "src/billing/webhook.ts",
      "retryWithLog",
      nearCopyCode,
    );

    assert.notEqual(nearCopy.hash, originalRetry.hash);
    assert.equal(multisetSize(nearCopy.tokens), 53);

    const overlapAtHalf = findDuplicate(nearCopy, [originalRetry], {
      blockAt: 0.5,
      ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
    });
    assert.deepEqual(overlapAtHalf, {
      file: "src/billing/retry.ts",
      name: "retry",
      score: 46 / 53,
      reason: "overlap",
    });

    const overlapAtOne = findDuplicate(nearCopy, [originalRetry], {
      blockAt: 1.0,
      ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
    });
    assert.equal(overlapAtOne, null);
  });

  it("normalizes strings, templates, regexes, numbers, and non-imported properties while keeping imported member names", () => {
    const fnA = normalizeCode(
      "src/a.ts",
      "formatA",
      `
        import * as path from "node:path";
        export function formatA(input: { label: string }, count: number): string {
          const prefix = "hello";
          const suffix = \`items: \${count}\`;
          const ok = /abc/.test(input.label);
          return path.join(prefix, ok ? suffix : "none", String(42));
        }
      `,
    );

    const fnB = normalizeCode(
      "src/b.ts",
      "formatB",
      `
        import * as path from "node:path";
        export function formatB(data: { title: string }, total: number): string {
          // completely different literals and non-imported property name
          const head = 'world';
          const tail = \`count=\${total}\`;
          const matched = /xyz/i.test(data.title);
          return path.join(head, matched ? tail : 'empty', String(999));
        }
      `,
    );

    assert.equal(fnA.normalized, fnB.normalized);
    assert.equal(fnA.hash, fnB.hash);
    assert.match(fnA.normalized, /path \. join/);
    assert.match(fnA.normalized, /p0 \. \$PROP/);

    const fnDifferentImportProp = normalizeCode(
      "src/c.ts",
      "formatC",
      `
        import * as path from "node:path";
        export function formatC(data: { title: string }, total: number): string {
          const head = 'world';
          const tail = \`count=\${total}\`;
          const matched = /xyz/i.test(data.title);
          return path.resolve(head, matched ? tail : 'empty', String(999));
        }
      `,
    );

    assert.notEqual(fnDifferentImportProp.hash, fnA.hash);
    assert.match(fnDifferentImportProp.normalized, /path \. resolve/);
  });

  it("does not flag unrelated functions, short functions, self-matches, or ignored test files, and breaks ties deterministically", () => {
    withFixtureCopy((dir) => {
      buildIndex(dir);
      const indexed: DuplicateFunctionInfo[] = allFunctions(dir).map((fn) => ({
        file: fn.file,
        name: fn.name,
        hash: fn.norm_hash ?? "",
        tokens: deserializeTokens(fn.tokens ?? "[]"),
      }));

      const retryEntry = indexed.find((fn) => fn.name === "retry");
      const chargeEntry = indexed.find((fn) => fn.name === "charge");
      const sessionEntry = indexed.find((fn) => fn.name === "isSessionActive");
      assert.ok(retryEntry && chargeEntry && sessionEntry);

      // Unrelated functions are not flagged against retry
      assert.equal(
        findDuplicate(chargeEntry, [retryEntry], {
          blockAt: 0.9,
          ignoreGlobs: [],
        }),
        null,
      );
      assert.equal(
        findDuplicate(sessionEntry, [retryEntry], {
          blockAt: 0.9,
          ignoreGlobs: [],
        }),
        null,
      );

      // Function under 8 tokens is never a candidate or match
      const tinyA = normalizeCode(
        "src/a.ts",
        "tinyA",
        "export function tinyA(x: number) { return x + 1; }",
      );
      const tinyB = normalizeCode(
        "src/b.ts",
        "tinyB",
        "export function tinyB(y: number) { return y + 2; }",
      );
      assert.equal(multisetSize(tinyA.tokens), 7);
      assert.equal(
        findDuplicate(tinyA, [tinyB], { blockAt: 0.5, ignoreGlobs: [] }),
        null,
      );

      // Function is never its own duplicate (same file)
      assert.equal(
        findDuplicate(retryEntry, indexed, { blockAt: 0.5, ignoreGlobs: [] }),
        null,
      );

      // Copy in a file matching **/*.test.ts is ignored
      const retryInTest: DuplicateFunctionInfo = {
        ...retryEntry,
        file: "src/billing/retry.test.ts",
        name: "retryCopy",
      };
      assert.equal(
        findDuplicate(retryInTest, [retryEntry], {
          blockAt: 0.5,
          ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
        }),
        null,
      );
      const retryInOther: DuplicateFunctionInfo = {
        ...retryEntry,
        file: "src/billing/other.ts",
        name: "retryCopy",
      };
      assert.equal(
        findDuplicate(retryInOther, [retryInTest], {
          blockAt: 0.5,
          ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
        }),
        null,
      );

      // Deterministic tie-breaking: file path ascending, then name ascending
      const hashTie = findDuplicate(
        retryInOther,
        [
          { ...retryEntry, file: "src/z.ts", name: "alpha" },
          { ...retryEntry, file: "src/a.ts", name: "zebra" },
          { ...retryEntry, file: "src/a.ts", name: "alpha" },
        ],
        { blockAt: 0.9, ignoreGlobs: [] },
      );
      assert.deepEqual(hashTie, {
        file: "src/a.ts",
        name: "alpha",
        score: 1,
        reason: "hash",
      });

      const overlapCandidate: DuplicateFunctionInfo = {
        file: "src/candidate.ts",
        name: "cand",
        hash: "cand-hash",
        tokens: { a: 4, b: 4, c: 2 },
      };
      const overlapTie = findDuplicate(
        overlapCandidate,
        [
          {
            file: "src/b.ts",
            name: "first",
            hash: "h1",
            tokens: { a: 4, b: 4, d: 2 },
          },
          {
            file: "src/a.ts",
            name: "second",
            hash: "h2",
            tokens: { a: 4, b: 4, d: 2 },
          },
          {
            file: "src/a.ts",
            name: "first",
            hash: "h3",
            tokens: { a: 4, b: 4, d: 2 },
          },
        ],
        { blockAt: 0.5, ignoreGlobs: [] },
      );
      assert.deepEqual(overlapTie, {
        file: "src/a.ts",
        name: "first",
        score: 8 / 12,
        reason: "overlap",
      });
    });
  });

  it("rebuilds the whole index when an existing sqlite index has NULL norm_hash rows", () => {
    withFixtureCopy((dir) => {
      assert.deepEqual(buildIndex(dir), { indexed: 5, skipped: 0, removed: 0 });

      const db = new DatabaseSync(getIndexPath(dir));
      try {
        db.exec("UPDATE functions SET norm_hash = NULL, tokens = NULL");
      } finally {
        db.close();
      }

      assert.deepEqual(buildIndex(dir), { indexed: 5, skipped: 0, removed: 0 });
      for (const fn of allFunctions(dir)) {
        assert.match(fn.norm_hash ?? "", /^[0-9a-f]{64}$/);
        assert.ok((fn.tokens ?? "").length > 2);
      }
    });
  });

  it("flags a renamed copy appended to the same file via overlap while excluding the candidate's own (file, name)", () => {
    withFixtureCopy((dir) => {
      buildIndex(dir);
      const headIndexed: DuplicateFunctionInfo[] = allFunctions(dir).map(
        (fn) => ({
          file: fn.file,
          name: fn.name,
          hash: fn.norm_hash ?? "",
          tokens: deserializeTokens(fn.tokens ?? "[]"),
        }),
      );

      const retryPath = path.join(dir, "src", "billing", "retry.ts");
      fs.appendFileSync(
        retryPath,
        [
          "",
          "export async function retryAgain<T>(",
          "  fn: () => Promise<T>,",
          "  limit = 5,",
          "): Promise<T> {",
          "  let err: unknown;",
          "  for (let i = 1; i <= limit; i += 1) {",
          "    try {",
          "      return await fn();",
          "    } catch (caught) {",
          "      err = caught;",
          "    }",
          "  }",
          "  throw err;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      buildIndex(dir);
      const updatedIndexed: DuplicateFunctionInfo[] = allFunctions(dir).map(
        (fn) => ({
          file: fn.file,
          name: fn.name,
          hash: fn.norm_hash ?? "",
          tokens: deserializeTokens(fn.tokens ?? "[]"),
        }),
      );

      const retryAgain = updatedIndexed.find(
        (fn) => fn.file === "src/billing/retry.ts" && fn.name === "retryAgain",
      );
      const originalRetry = headIndexed.find(
        (fn) => fn.file === "src/billing/retry.ts" && fn.name === "retry",
      );
      assert.ok(retryAgain && originalRetry);

      // (a) Same-file renamed copy is flagged with reason "overlap" and score 1
      assert.deepEqual(
        findDuplicate(retryAgain, headIndexed, {
          blockAt: 0.9,
          ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
        }),
        {
          file: "src/billing/retry.ts",
          name: "retry",
          score: 1,
          reason: "overlap",
        },
      );
      assert.deepEqual(
        findDuplicate(retryAgain, updatedIndexed, {
          blockAt: 0.9,
          ignoreGlobs: ["**/*.test.ts", "**/*.spec.ts"],
        }),
        {
          file: "src/billing/retry.ts",
          name: "retry",
          score: 1,
          reason: "overlap",
        },
      );

      // (b) Candidate's own (file, name) entry is never matched
      assert.equal(
        findDuplicate(originalRetry, headIndexed, {
          blockAt: 0.5,
          ignoreGlobs: [],
        }),
        null,
      );
      assert.equal(
        findDuplicate(retryAgain, [retryAgain], {
          blockAt: 0.5,
          ignoreGlobs: [],
        }),
        null,
      );

      // (c) Different-file exact-hash match still takes precedence with reason "hash"
      const otherFileCopy: DuplicateFunctionInfo = {
        ...originalRetry,
        file: "src/billing/other.ts",
        name: "otherRetry",
      };
      assert.deepEqual(
        findDuplicate(retryAgain, [originalRetry, otherFileCopy], {
          blockAt: 0.9,
          ignoreGlobs: [],
        }),
        {
          file: "src/billing/other.ts",
          name: "otherRetry",
          score: 1,
          reason: "hash",
        },
      );
    });
  });
});
