import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { buildIndex, getIndexPath } from "../src/index/build.js";
import {
  allFunctions,
  exportsOfFile,
  functionsInFile,
  importersOf,
  importsOf,
  neighbors,
} from "../src/index/query.js";

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot =
  path.basename(path.dirname(currentDir)) === "dist"
    ? path.resolve(currentDir, "..", "..")
    : path.resolve(currentDir, "..");
const fixtureSource = path.join(repoRoot, "test", "fixtures", "billing-webhook");

function withFixtureCopy(fn: (dir: string) => void): void {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "brain-index-test-"));
  const repoDir = path.join(tempRoot, "billing-webhook");
  fs.cpSync(fixtureSource, repoDir, { recursive: true });
  try {
    fn(repoDir);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function dumpAllTables(repoDir: string): {
  files: Array<{ path: string; content_hash: string }>;
  functions: Array<{
    file: string;
    name: string;
    exported: number;
    start_line: number;
    norm_hash: string | null;
    tokens: string | null;
  }>;
  imports: Array<{ from_file: string; to_file: string }>;
} {
  const db = new DatabaseSync(getIndexPath(repoDir), { readOnly: true });
  try {
    const files = db
      .prepare("SELECT path, content_hash FROM files ORDER BY path ASC")
      .all() as Array<{ path: string; content_hash: string }>;
    const functions = db
      .prepare(
        "SELECT file, name, exported, start_line, norm_hash, tokens FROM functions ORDER BY file ASC, start_line ASC, name ASC, exported ASC",
      )
      .all() as Array<{
      file: string;
      name: string;
      exported: number;
      start_line: number;
      norm_hash: string | null;
      tokens: string | null;
    }>;
    const imports = db
      .prepare(
        "SELECT from_file, to_file FROM imports ORDER BY from_file ASC, to_file ASC",
      )
      .all() as Array<{ from_file: string; to_file: string }>;
    return {
      files: files.map((r) => ({ ...r })),
      functions: functions.map((r) => ({ ...r })),
      imports: imports.map((r) => ({ ...r })),
    };
  } finally {
    db.close();
  }
}

function assertNormalizedAndPickMeta(
  fns: Array<{
    file: string;
    name: string;
    exported: boolean;
    start_line: number;
    norm_hash: string | null;
    tokens: string | null;
  }>,
): Array<{ file: string; name: string; exported: boolean; start_line: number }> {
  for (const fn of fns) {
    assert.equal(typeof fn.norm_hash, "string");
    assert.match(fn.norm_hash ?? "", /^[0-9a-f]{64}$/);
    assert.equal(typeof fn.tokens, "string");
    const pairs = JSON.parse(fn.tokens ?? "[]") as Array<[string, number]>;
    assert.equal(Array.isArray(pairs), true);
    assert.ok(pairs.length > 0);
  }
  return fns.map(({ file, name, exported, start_line }) => ({
    file,
    name,
    exported,
    start_line,
  }));
}

describe("symbol and import index", () => {
  it("indexes the billing-webhook fixture with exact functions, exports, imports, and neighbors", () => {
    withFixtureCopy((dir) => {
      const counts = buildIndex(dir);
      assert.deepEqual(counts, { indexed: 5, skipped: 0, removed: 0 });
      assert.equal(fs.existsSync(getIndexPath(dir)), true);

      assert.deepEqual(
        assertNormalizedAndPickMeta(
          functionsInFile(dir, "src/billing/retry.ts"),
        ),
        [
          {
            file: "src/billing/retry.ts",
            name: "retry",
            exported: true,
            start_line: 1,
          },
        ],
      );

      assert.deepEqual(
        assertNormalizedAndPickMeta(exportsOfFile(dir, "src/billing/retry.ts")),
        [
          {
            file: "src/billing/retry.ts",
            name: "retry",
            exported: true,
            start_line: 1,
          },
        ],
      );

      assert.deepEqual(importsOf(dir, "src/billing/webhook.ts"), [
        "src/billing/charge.ts",
      ]);
      assert.deepEqual(importersOf(dir, "src/billing/charge.ts"), [
        "src/billing/webhook.test.ts",
        "src/billing/webhook.ts",
      ]);
      assert.deepEqual(neighbors(dir, "src/billing/webhook.ts"), [
        "src/billing/charge.ts",
        "src/billing/webhook.test.ts",
      ]);

      assert.deepEqual(assertNormalizedAndPickMeta(allFunctions(dir)), [
        {
          file: "src/auth/session.ts",
          name: "isSessionActive",
          exported: true,
          start_line: 7,
        },
        {
          file: "src/billing/charge.ts",
          name: "charge",
          exported: true,
          start_line: 9,
        },
        {
          file: "src/billing/charge.ts",
          name: "getCharges",
          exported: true,
          start_line: 22,
        },
        {
          file: "src/billing/charge.ts",
          name: "resetCharges",
          exported: true,
          start_line: 26,
        },
        {
          file: "src/billing/retry.ts",
          name: "retry",
          exported: true,
          start_line: 1,
        },
        {
          file: "src/billing/webhook.ts",
          name: "handleBillingWebhook",
          exported: true,
          start_line: 16,
        },
        {
          file: "src/billing/webhook.ts",
          name: "resetProcessedEvents",
          exported: true,
          start_line: 25,
        },
      ]);
    });
  });

  it("skips unchanged files on a second run and re-indexes only an edited file", () => {
    withFixtureCopy((dir) => {
      assert.deepEqual(buildIndex(dir), { indexed: 5, skipped: 0, removed: 0 });
      assert.deepEqual(buildIndex(dir), { indexed: 0, skipped: 5, removed: 0 });

      const retryPath = path.join(dir, "src", "billing", "retry.ts");
      const updatedRetry = [
        fs.readFileSync(retryPath, "utf8").trimEnd(),
        "",
        "function internalDelay(ms: number): number {",
        "  return ms;",
        "}",
        "",
        "export class RetryPolicy {",
        "  nextDelay(attempt: number): number {",
        "    return internalDelay(attempt * 10);",
        "  }",
        "}",
        "",
      ].join("\n");
      fs.writeFileSync(retryPath, updatedRetry, "utf8");

      assert.deepEqual(buildIndex(dir), { indexed: 1, skipped: 4, removed: 0 });

      assert.deepEqual(
        assertNormalizedAndPickMeta(
          functionsInFile(dir, "src/billing/retry.ts"),
        ),
        [
          {
            file: "src/billing/retry.ts",
            name: "retry",
            exported: true,
            start_line: 1,
          },
          {
            file: "src/billing/retry.ts",
            name: "internalDelay",
            exported: false,
            start_line: 16,
          },
          {
            file: "src/billing/retry.ts",
            name: "RetryPolicy.nextDelay",
            exported: true,
            start_line: 21,
          },
        ],
      );

      assert.deepEqual(
        assertNormalizedAndPickMeta(exportsOfFile(dir, "src/billing/retry.ts")),
        [
          {
            file: "src/billing/retry.ts",
            name: "retry",
            exported: true,
            start_line: 1,
          },
          {
            file: "src/billing/retry.ts",
            name: "RetryPolicy.nextDelay",
            exported: true,
            start_line: 21,
          },
        ],
      );
    });
  });

  it("removes a deleted file and its functions and import edges from the index", () => {
    withFixtureCopy((dir) => {
      assert.deepEqual(buildIndex(dir), { indexed: 5, skipped: 0, removed: 0 });

      fs.rmSync(path.join(dir, "src", "auth", "session.ts"));
      assert.deepEqual(buildIndex(dir), { indexed: 0, skipped: 4, removed: 1 });
      assert.deepEqual(functionsInFile(dir, "src/auth/session.ts"), []);

      fs.rmSync(path.join(dir, "src", "billing", "webhook.test.ts"));
      assert.deepEqual(buildIndex(dir), { indexed: 0, skipped: 3, removed: 1 });
      assert.deepEqual(importersOf(dir, "src/billing/webhook.ts"), []);
      assert.deepEqual(neighbors(dir, "src/billing/webhook.ts"), [
        "src/billing/charge.ts",
      ]);
    });
  });

  it("matches an incremental index dump identically after deleting the sqlite file and rebuilding", () => {
    withFixtureCopy((dir) => {
      buildIndex(dir);

      const retryPath = path.join(dir, "src", "billing", "retry.ts");
      fs.appendFileSync(
        retryPath,
        "\nexport function shouldRetry(code: number): boolean {\n  return code >= 500;\n}\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "src", "billing", "audit.ts"),
        'import { getCharges } from "./charge.ts";\n\nexport function chargeCount(): number {\n  return getCharges().length;\n}\n',
        "utf8",
      );
      fs.rmSync(path.join(dir, "src", "auth", "session.ts"));

      const incrementalCounts = buildIndex(dir);
      assert.deepEqual(incrementalCounts, {
        indexed: 2,
        skipped: 3,
        removed: 1,
      });
      const incrementalDump = dumpAllTables(dir);
      assert.ok(incrementalDump.functions.length > 0);
      for (const row of incrementalDump.functions) {
        assert.notEqual(row.norm_hash, null);
        assert.match(row.norm_hash ?? "", /^[0-9a-f]{64}$/);
        assert.notEqual(row.tokens, null);
        assert.ok((row.tokens ?? "").length > 2);
      }

      fs.rmSync(getIndexPath(dir));
      assert.equal(fs.existsSync(getIndexPath(dir)), false);

      const afterDeleteCounts = buildIndex(dir);
      assert.deepEqual(afterDeleteCounts, {
        indexed: 5,
        skipped: 0,
        removed: 0,
      });
      const rebuiltAfterDeleteDump = dumpAllTables(dir);
      assert.deepEqual(rebuiltAfterDeleteDump, incrementalDump);

      const rebuildOptionCounts = buildIndex(dir, { rebuild: true });
      assert.deepEqual(rebuildOptionCounts, {
        indexed: 5,
        skipped: 0,
        removed: 0,
      });
      assert.deepEqual(dumpAllTables(dir), incrementalDump);
    });
  });

  it("skips node_modules, .brain/cache, and .d.ts files while indexing files with type errors or unresolved imports", () => {
    withFixtureCopy((dir) => {
      fs.mkdirSync(path.join(dir, "node_modules", "fake-pkg"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(dir, "node_modules", "fake-pkg", "index.ts"),
        "export function ignoredPkgFn(): number { return 1; }\n",
        "utf8",
      );
      fs.mkdirSync(path.join(dir, ".brain", "cache"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, ".brain", "cache", "scratch.ts"),
        "export function ignoredCacheFn(): number { return 2; }\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "src", "billing", "types.d.ts"),
        "export declare function ignoredDeclFn(): void;\n",
        "utf8",
      );
      fs.writeFileSync(
        path.join(dir, "src", "billing", "broken.ts"),
        [
          'import { missingSymbol } from "./does-not-exist.ts";',
          'import { charge } from "./charge.ts";',
          "",
          "export function brokenFn(): number {",
          '  const wrongType: number = "not a number";',
          "  void missingSymbol;",
          "  void charge;",
          "  return wrongType;",
          "}",
          "",
        ].join("\n"),
        "utf8",
      );

      const counts = buildIndex(dir);
      assert.deepEqual(counts, { indexed: 6, skipped: 0, removed: 0 });

      assert.deepEqual(
        assertNormalizedAndPickMeta(
          functionsInFile(dir, "src/billing/broken.ts"),
        ),
        [
          {
            file: "src/billing/broken.ts",
            name: "brokenFn",
            exported: true,
            start_line: 4,
          },
        ],
      );
      assert.deepEqual(importsOf(dir, "src/billing/broken.ts"), [
        "src/billing/charge.ts",
      ]);

      const dump = dumpAllTables(dir);
      assert.deepEqual(
        dump.files.map((f) => f.path),
        [
          "src/auth/session.ts",
          "src/billing/broken.ts",
          "src/billing/charge.ts",
          "src/billing/retry.ts",
          "src/billing/webhook.test.ts",
          "src/billing/webhook.ts",
        ],
      );
    });
  });
});
