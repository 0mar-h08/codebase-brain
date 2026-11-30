import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { replaceInFile } from "./helpers.js";

function withTempFile(
  initialContent: string,
  fn: (filePath: string) => void,
): void {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brain-helpers-test-"));
  const filePath = path.join(tempDir, "sample.txt");
  fs.writeFileSync(filePath, initialContent, "utf8");
  try {
    fn(filePath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe("test helpers: replaceInFile", () => {
  it("throws when target string or RegExp is absent and leaves file unchanged", () => {
    const content = "alpha\nbeta\ngamma\n";
    withTempFile(content, (filePath) => {
      assert.throws(
        () => replaceInFile(filePath, "missing", "delta"),
        /expected exactly 1 match.*found 0/,
      );
      assert.throws(
        () => replaceInFile(filePath, /not-here\r?\n/, "delta"),
        /expected exactly 1 match.*found 0/,
      );
      assert.equal(fs.readFileSync(filePath, "utf8"), content);
    });
  });

  it("throws when target string or RegExp occurs twice and leaves file unchanged", () => {
    const content = "dup\nmiddle\ndup\n";
    withTempFile(content, (filePath) => {
      assert.throws(
        () => replaceInFile(filePath, "dup", "once"),
        /expected exactly 1 match.*found 2/,
      );
      assert.throws(
        () => replaceInFile(filePath, /dup\r?\n/, "once\n"),
        /expected exactly 1 match.*found 2/,
      );
      assert.equal(fs.readFileSync(filePath, "utf8"), content);
    });
  });

  it("throws when replacement produces identical content", () => {
    const content = "unchanged line\n";
    withTempFile(content, (filePath) => {
      assert.throws(
        () => replaceInFile(filePath, "unchanged", "unchanged"),
        /did not change file content/,
      );
      assert.equal(fs.readFileSync(filePath, "utf8"), content);
    });
  });

  it("replaces single occurrence in LF content for string and multi-line RegExp", () => {
    const lfContent =
      "line one\n  if (flag) {\n    return false;\n  }\nline end\n";
    withTempFile(lfContent, (filePath) => {
      replaceInFile(filePath, "line one", "line 1");
      assert.equal(
        fs.readFileSync(filePath, "utf8"),
        "line 1\n  if (flag) {\n    return false;\n  }\nline end\n",
      );

      replaceInFile(
        filePath,
        /  if \(flag\) \{\r?\n    return false;\r?\n  \}\r?\n/,
        "",
      );
      assert.equal(fs.readFileSync(filePath, "utf8"), "line 1\nline end\n");
    });
  });

  it("replaces single occurrence in CRLF content for string and multi-line RegExp", () => {
    const crlfContent =
      "line one\r\n  if (flag) {\r\n    return false;\r\n  }\r\nline end\r\n";
    withTempFile(crlfContent, (filePath) => {
      replaceInFile(filePath, "line one", "line 1");
      assert.equal(
        fs.readFileSync(filePath, "utf8"),
        "line 1\r\n  if (flag) {\r\n    return false;\r\n  }\r\nline end\r\n",
      );

      replaceInFile(
        filePath,
        /  if \(flag\) \{\r?\n    return false;\r?\n  \}\r?\n/,
        "",
      );
      assert.equal(
        fs.readFileSync(filePath, "utf8"),
        "line 1\r\nline end\r\n",
      );
    });
  });
});
