import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { loadConfig, normalizePath } from "../config.js";
import { normalizeFunction } from "../dupes/normalize.js";
import { serializeTokens } from "../dupes/score.js";

export interface BuildIndexOptions {
  rebuild?: boolean;
}

export interface BuildIndexResult {
  indexed: number;
  skipped: number;
  removed: number;
}

export interface ExtractedFunction {
  name: string;
  exported: boolean;
  start_line: number;
  norm_hash: string;
  tokens: string;
}

interface EnclosingClass {
  name: string | undefined;
  exported: boolean;
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function getIndexPath(repoRoot: string): string {
  return path.join(path.resolve(repoRoot), ".brain", "cache", "index.sqlite");
}

function isSkippedRelativePath(relPath: string): boolean {
  if (
    relPath.length === 0 ||
    relPath === ".." ||
    relPath.startsWith("../") ||
    path.isAbsolute(relPath)
  ) {
    return true;
  }

  if (/\.d\.[cm]?ts$/i.test(relPath)) {
    return true;
  }

  const segments = relPath.split("/");
  if (segments.includes("node_modules")) {
    return true;
  }

  if (relPath === ".brain/cache" || relPath.startsWith(".brain/cache/")) {
    return true;
  }

  return false;
}

function hashContent(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) {
    return false;
  }
  const modifiers = ts.getModifiers(node);
  return modifiers !== undefined && modifiers.some((m) => m.kind === kind);
}

function getStartLine(sourceFile: ts.SourceFile, node: ts.Node): number {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
  );
}

function getPropertyNameText(
  name: ts.PropertyName,
  sourceFile: ts.SourceFile,
): string {
  if (
    ts.isIdentifier(name) ||
    ts.isStringLiteral(name) ||
    ts.isNumericLiteral(name) ||
    ts.isPrivateIdentifier(name)
  ) {
    return name.text;
  }
  return name.getText(sourceFile);
}

export function extractFunctions(
  sourceFile: ts.SourceFile,
): ExtractedFunction[] {
  const explicitlyExported = new Set<string>();
  for (const stmt of sourceFile.statements) {
    if (
      ts.isExportDeclaration(stmt) &&
      !stmt.moduleSpecifier &&
      stmt.exportClause &&
      ts.isNamedExports(stmt.exportClause)
    ) {
      for (const el of stmt.exportClause.elements) {
        explicitlyExported.add((el.propertyName ?? el.name).text);
      }
    } else if (
      ts.isExportAssignment(stmt) &&
      !stmt.isExportEquals &&
      ts.isIdentifier(stmt.expression)
    ) {
      explicitlyExported.add(stmt.expression.text);
    }
  }

  const results: ExtractedFunction[] = [];

  function visit(
    node: ts.Node,
    enclosingClass: EnclosingClass | undefined,
    isTopLevel: boolean,
  ): void {
    if (ts.isFunctionDeclaration(node)) {
      if (node.body) {
        const name =
          node.name?.text ??
          (hasModifier(node, ts.SyntaxKind.DefaultKeyword)
            ? "default"
            : undefined);
        if (name) {
          const exported =
            isTopLevel &&
            (hasModifier(node, ts.SyntaxKind.ExportKeyword) ||
              explicitlyExported.has(name));
          const norm = normalizeFunction(node, sourceFile);
          results.push({
            name,
            exported,
            start_line: getStartLine(sourceFile, node),
            norm_hash: norm.hash,
            tokens: serializeTokens(norm.tokens),
          });
        }
        visit(node.body, undefined, false);
      }
      return;
    }

    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const isTopLevelClass = ts.isClassDeclaration(node) && isTopLevel;
      const className = node.name?.text;
      const classExported =
        isTopLevelClass &&
        (hasModifier(node, ts.SyntaxKind.ExportKeyword) ||
          (className !== undefined && explicitlyExported.has(className)));
      const nextClass: EnclosingClass = {
        name: className,
        exported: classExported,
      };
      for (const member of node.members) {
        visit(member, nextClass, false);
      }
      return;
    }

    if (ts.isMethodDeclaration(node)) {
      if (node.body) {
        const methodName = getPropertyNameText(node.name, sourceFile);
        const fullName = enclosingClass?.name
          ? `${enclosingClass.name}.${methodName}`
          : methodName;
        const isPrivate =
          hasModifier(node, ts.SyntaxKind.PrivateKeyword) ||
          ts.isPrivateIdentifier(node.name);
        const exported = Boolean(enclosingClass?.exported && !isPrivate);
        const norm = normalizeFunction(node, sourceFile);
        results.push({
          name: fullName,
          exported,
          start_line: getStartLine(sourceFile, node),
          norm_hash: norm.hash,
          tokens: serializeTokens(norm.tokens),
        });
        visit(node.body, undefined, false);
      }
      return;
    }

    if (ts.isPropertyDeclaration(node)) {
      if (
        node.initializer &&
        (ts.isArrowFunction(node.initializer) ||
          ts.isFunctionExpression(node.initializer))
      ) {
        const propName = getPropertyNameText(node.name, sourceFile);
        const fullName = enclosingClass?.name
          ? `${enclosingClass.name}.${propName}`
          : propName;
        const isPrivate =
          hasModifier(node, ts.SyntaxKind.PrivateKeyword) ||
          ts.isPrivateIdentifier(node.name);
        const exported = Boolean(enclosingClass?.exported && !isPrivate);
        const norm = normalizeFunction(node.initializer, sourceFile);
        results.push({
          name: fullName,
          exported,
          start_line: getStartLine(sourceFile, node),
          norm_hash: norm.hash,
          tokens: serializeTokens(norm.tokens),
        });
        visit(node.initializer.body, undefined, false);
        return;
      }
      if (node.initializer) {
        visit(node.initializer, undefined, false);
      }
      return;
    }

    if (ts.isVariableStatement(node)) {
      const stmtExported =
        isTopLevel && hasModifier(node, ts.SyntaxKind.ExportKeyword);
      for (const decl of node.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer &&
          (ts.isArrowFunction(decl.initializer) ||
            ts.isFunctionExpression(decl.initializer))
        ) {
          const name = decl.name.text;
          const exported =
            isTopLevel && (stmtExported || explicitlyExported.has(name));
          const norm = normalizeFunction(decl.initializer, sourceFile);
          results.push({
            name,
            exported,
            start_line: getStartLine(sourceFile, decl),
            norm_hash: norm.hash,
            tokens: serializeTokens(norm.tokens),
          });
          visit(decl.initializer.body, undefined, false);
        } else if (decl.initializer) {
          visit(decl.initializer, undefined, false);
        }
      }
      return;
    }

    if (ts.isExportAssignment(node)) {
      if (
        !node.isExportEquals &&
        (ts.isArrowFunction(node.expression) ||
          ts.isFunctionExpression(node.expression))
      ) {
        const norm = normalizeFunction(node.expression, sourceFile);
        results.push({
          name: "default",
          exported: true,
          start_line: getStartLine(sourceFile, node),
          norm_hash: norm.hash,
          tokens: serializeTokens(norm.tokens),
        });
        visit(node.expression.body, undefined, false);
        return;
      }
      visit(node.expression, undefined, false);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, enclosingClass, false));
  }

  for (const stmt of sourceFile.statements) {
    visit(stmt, undefined, true);
  }

  results.sort((a, b) => {
    if (a.start_line !== b.start_line) {
      return a.start_line - b.start_line;
    }
    const nameCmp = compareStrings(a.name, b.name);
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return Number(a.exported) - Number(b.exported);
  });

  return results;
}

function extractModuleSpecifiers(sourceFile: ts.SourceFile): string[] {
  const specifiers = new Set<string>();

  function visit(node: ts.Node): void {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.add(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.add(node.moduleReference.expression.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length >= 1 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      specifiers.add(node.arguments[0].text);
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return [...specifiers].sort(compareStrings);
}

function initSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (
      path TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS functions (
      file TEXT NOT NULL,
      name TEXT NOT NULL,
      exported INTEGER NOT NULL,
      start_line INTEGER NOT NULL,
      norm_hash TEXT DEFAULT NULL,
      tokens TEXT DEFAULT NULL
    );

    CREATE TABLE IF NOT EXISTS imports (
      from_file TEXT NOT NULL,
      to_file TEXT NOT NULL,
      PRIMARY KEY (from_file, to_file)
    );

    CREATE INDEX IF NOT EXISTS idx_functions_file ON functions(file);
    CREATE INDEX IF NOT EXISTS idx_imports_from ON imports(from_file);
    CREATE INDEX IF NOT EXISTS idx_imports_to ON imports(to_file);
  `);
}

export function buildIndex(
  repoRoot: string,
  options: BuildIndexOptions = {},
): BuildIndexResult {
  const resolvedRoot = path.resolve(repoRoot);
  const configResult = loadConfig(resolvedRoot);
  if (!configResult.ok) {
    throw new Error(`config_invalid: ${configResult.error}`);
  }

  const tsconfigPath = path.resolve(
    resolvedRoot,
    configResult.config.compiler.tsconfig,
  );
  const readResult = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (readResult.error) {
    const message = ts.flattenDiagnosticMessageText(
      readResult.error.messageText,
      "\n",
    );
    throw new Error(`Could not read ${tsconfigPath}: ${message}`);
  }

  const parsedConfig = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    path.dirname(tsconfigPath),
    undefined,
    tsconfigPath,
  );

  const compilerHost = ts.createCompilerHost(parsedConfig.options);
  const program = ts.createProgram({
    rootNames: parsedConfig.fileNames,
    options: parsedConfig.options,
    host: compilerHost,
  });

  const currentFiles = new Map<
    string,
    { sourceFile: ts.SourceFile; contentHash: string }
  >();
  const canonicalByLower = new Map<string, string>();

  for (const sourceFile of program.getSourceFiles()) {
    if (sourceFile.isDeclarationFile) {
      continue;
    }
    const relPath = normalizePath(
      path.relative(resolvedRoot, sourceFile.fileName),
    );
    if (isSkippedRelativePath(relPath)) {
      continue;
    }
    currentFiles.set(relPath, {
      sourceFile,
      contentHash: hashContent(sourceFile.getFullText()),
    });
    canonicalByLower.set(relPath.toLowerCase(), relPath);
  }

  const indexPath = getIndexPath(resolvedRoot);
  fs.mkdirSync(path.dirname(indexPath), { recursive: true });

  if (options.rebuild && fs.existsSync(indexPath)) {
    fs.rmSync(indexPath, { force: true });
  }

  let db = new DatabaseSync(indexPath);
  try {
    initSchema(db);

    const hasNullNormHash = db
      .prepare("SELECT 1 FROM functions WHERE norm_hash IS NULL LIMIT 1")
      .get();
    if (hasNullNormHash !== undefined) {
      db.close();
      fs.rmSync(indexPath, { force: true });
      db = new DatabaseSync(indexPath);
      initSchema(db);
    }

    const existingRows = db
      .prepare("SELECT path, content_hash FROM files ORDER BY path ASC")
      .all() as Array<{ path: string; content_hash: string }>;

    const existingFiles = new Map<string, string>();
    for (const row of existingRows) {
      existingFiles.set(row.path, row.content_hash);
    }

    const removedPaths = [...existingFiles.keys()]
      .filter((p) => !currentFiles.has(p))
      .sort(compareStrings);

    const allCurrentPaths = [...currentFiles.keys()].sort(compareStrings);
    const toIndexPaths: string[] = [];
    let skipped = 0;

    for (const relPath of allCurrentPaths) {
      const entry = currentFiles.get(relPath);
      if (!entry) {
        continue;
      }
      if (existingFiles.get(relPath) === entry.contentHash) {
        skipped += 1;
      } else {
        toIndexPaths.push(relPath);
      }
    }

    const resolutionCache = ts.createModuleResolutionCache(
      resolvedRoot,
      (fileName) =>
        ts.sys.useCaseSensitiveFileNames ? fileName : fileName.toLowerCase(),
      parsedConfig.options,
    );

    const deleteFunctionsStmt = db.prepare(
      "DELETE FROM functions WHERE file = ?",
    );
    const deleteImportsForRemovedStmt = db.prepare(
      "DELETE FROM imports WHERE from_file = ? OR to_file = ?",
    );
    const deleteImportsFromStmt = db.prepare(
      "DELETE FROM imports WHERE from_file = ?",
    );
    const deleteFileStmt = db.prepare("DELETE FROM files WHERE path = ?");
    const upsertFileStmt = db.prepare(
      "INSERT OR REPLACE INTO files (path, content_hash) VALUES (?, ?)",
    );
    const insertFunctionStmt = db.prepare(
      "INSERT INTO functions (file, name, exported, start_line, norm_hash, tokens) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const insertImportStmt = db.prepare(
      "INSERT OR IGNORE INTO imports (from_file, to_file) VALUES (?, ?)",
    );

    db.exec("BEGIN");
    try {
      for (const removedPath of removedPaths) {
        deleteFunctionsStmt.run(removedPath);
        deleteImportsForRemovedStmt.run(removedPath, removedPath);
        deleteFileStmt.run(removedPath);
      }

      for (const relPath of toIndexPaths) {
        const entry = currentFiles.get(relPath);
        if (!entry) {
          continue;
        }
        const { sourceFile, contentHash } = entry;
        const functions = extractFunctions(sourceFile);
        const specifiers = extractModuleSpecifiers(sourceFile);

        const resolvedTargets = new Set<string>();
        for (const specifier of specifiers) {
          const resolved = ts.resolveModuleName(
            specifier,
            sourceFile.fileName,
            parsedConfig.options,
            compilerHost,
            resolutionCache,
          );
          const resolvedFileName = resolved.resolvedModule?.resolvedFileName;
          if (!resolvedFileName) {
            continue;
          }
          const rawTargetRel = normalizePath(
            path.relative(resolvedRoot, resolvedFileName),
          );
          const canonicalTarget = currentFiles.has(rawTargetRel)
            ? rawTargetRel
            : ts.sys.useCaseSensitiveFileNames
              ? undefined
              : canonicalByLower.get(rawTargetRel.toLowerCase());
          if (canonicalTarget && canonicalTarget !== relPath) {
            resolvedTargets.add(canonicalTarget);
          }
        }

        upsertFileStmt.run(relPath, contentHash);
        deleteFunctionsStmt.run(relPath);
        for (const fn of functions) {
          insertFunctionStmt.run(
            relPath,
            fn.name,
            fn.exported ? 1 : 0,
            fn.start_line,
            fn.norm_hash,
            fn.tokens,
          );
        }

        deleteImportsFromStmt.run(relPath);
        for (const target of [...resolvedTargets].sort(compareStrings)) {
          insertImportStmt.run(relPath, target);
        }
      }

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return {
      indexed: toIndexPaths.length,
      skipped,
      removed: removedPaths.length,
    };
  } finally {
    db.close();
  }
}
