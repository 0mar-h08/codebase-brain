import crypto from "node:crypto";
import ts from "typescript";

export type FunctionLikeNode =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression;

export type TokenMultiset = Record<string, number>;

export interface NormalizedFunction {
  normalized: string;
  hash: string;
  tokens: TokenMultiset;
}

const STR_PLACEHOLDER = "$STR";
const NUM_PLACEHOLDER = "$NUM";
const PROP_PLACEHOLDER = "$PROP";

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectImportedBindings(sourceFile: ts.SourceFile): Set<string> {
  const imported = new Set<string>();

  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      if (stmt.importClause.name) {
        imported.add(stmt.importClause.name.text);
      }
      const bindings = stmt.importClause.namedBindings;
      if (bindings) {
        if (ts.isNamespaceImport(bindings)) {
          imported.add(bindings.name.text);
        } else if (ts.isNamedImports(bindings)) {
          for (const el of bindings.elements) {
            imported.add(el.name.text);
          }
        }
      }
    } else if (ts.isImportEqualsDeclaration(stmt)) {
      imported.add(stmt.name.text);
    }
  }

  return imported;
}

function registerBindingName(
  name: ts.BindingName,
  localBindings: Map<string, string>,
): void {
  if (ts.isIdentifier(name)) {
    if (!localBindings.has(name.text)) {
      localBindings.set(name.text, `p${localBindings.size}`);
    }
    return;
  }

  if (ts.isObjectBindingPattern(name)) {
    for (const el of name.elements) {
      registerBindingName(el.name, localBindings);
    }
    return;
  }

  if (ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        registerBindingName(el.name, localBindings);
      }
    }
  }
}

function collectLocalBindings(node: FunctionLikeNode): Map<string, string> {
  const localBindings = new Map<string, string>();

  for (const param of node.parameters) {
    registerBindingName(param.name, localBindings);
  }

  if (!node.body) {
    return localBindings;
  }

  const visit = (current: ts.Node): void => {
    if (ts.isTypeNode(current)) {
      return;
    }

    if (ts.isVariableDeclaration(current)) {
      registerBindingName(current.name, localBindings);
    } else if (ts.isParameter(current)) {
      registerBindingName(current.name, localBindings);
    } else if (
      (ts.isFunctionDeclaration(current) || ts.isClassDeclaration(current)) &&
      current.name
    ) {
      if (!localBindings.has(current.name.text)) {
        localBindings.set(current.name.text, `p${localBindings.size}`);
      }
    }

    ts.forEachChild(current, visit);
  };

  visit(node.body);
  return localBindings;
}

function isOnImportedBinding(
  expr: ts.Expression,
  importedBindings: Set<string>,
  localBindings: Map<string, string>,
): boolean {
  let current: ts.Expression = expr;
  while (ts.isPropertyAccessExpression(current)) {
    current = current.expression;
  }
  return (
    ts.isIdentifier(current) &&
    importedBindings.has(current.text) &&
    !localBindings.has(current.text)
  );
}

function scanPrintedTokens(printed: string): string[] {
  const scanner = ts.createScanner(
    ts.ScriptTarget.Latest,
    true,
    ts.LanguageVariant.Standard,
    printed,
  );

  const tokens: string[] = [];
  const templateDepthStack: number[] = [];
  let braceDepth = 0;

  let kind = scanner.scan();
  while (kind !== ts.SyntaxKind.EndOfFileToken) {
    if (kind === ts.SyntaxKind.TemplateHead) {
      tokens.push(STR_PLACEHOLDER, "${");
      templateDepthStack.push(braceDepth);
      braceDepth += 1;
    } else if (kind === ts.SyntaxKind.OpenBraceToken) {
      tokens.push("{");
      braceDepth += 1;
    } else if (kind === ts.SyntaxKind.CloseBraceToken) {
      braceDepth -= 1;
      if (
        templateDepthStack.length > 0 &&
        templateDepthStack[templateDepthStack.length - 1] === braceDepth
      ) {
        kind = scanner.reScanTemplateToken(false);
        tokens.push("}");
        if (kind === ts.SyntaxKind.TemplateMiddle) {
          tokens.push(STR_PLACEHOLDER, "${");
          braceDepth += 1;
        } else {
          tokens.push(STR_PLACEHOLDER);
          templateDepthStack.pop();
        }
      } else {
        tokens.push("}");
      }
    } else {
      tokens.push(scanner.getTokenText());
    }

    kind = scanner.scan();
  }

  return tokens;
}

export function buildTokenMultiset(tokens: readonly string[]): TokenMultiset {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }

  const multiset: TokenMultiset = {};
  const sortedKeys = [...counts.keys()].sort(compareStrings);
  for (const key of sortedKeys) {
    const count = counts.get(key);
    if (count !== undefined) {
      Object.defineProperty(multiset, key, {
        value: count,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return multiset;
}

export function normalizeFunction(
  node: FunctionLikeNode,
  sourceFile: ts.SourceFile,
): NormalizedFunction {
  if (!node.body) {
    const empty = "";
    return {
      normalized: empty,
      hash: crypto.createHash("sha256").update(empty, "utf8").digest("hex"),
      tokens: {},
    };
  }

  const importedBindings = collectImportedBindings(sourceFile);
  const localBindings = collectLocalBindings(node);

  const transformer: ts.TransformerFactory<ts.ConciseBody> = (context) => {
    const visit = (current: ts.Node): ts.Node => {
      if (ts.isTypeNode(current)) {
        return current;
      }

      if (
        ts.isStringLiteral(current) ||
        ts.isNoSubstitutionTemplateLiteral(current) ||
        ts.isRegularExpressionLiteral(current)
      ) {
        return ts.factory.createIdentifier(STR_PLACEHOLDER);
      }

      if (ts.isNumericLiteral(current) || ts.isBigIntLiteral(current)) {
        return ts.factory.createIdentifier(NUM_PLACEHOLDER);
      }

      if (ts.isTemplateExpression(current)) {
        const newSpans = current.templateSpans.map((span, idx) => {
          const newExpr = ts.visitNode(span.expression, visit) as ts.Expression;
          const isLast = idx === current.templateSpans.length - 1;
          const newLit = isLast
            ? ts.factory.createTemplateTail(STR_PLACEHOLDER)
            : ts.factory.createTemplateMiddle(STR_PLACEHOLDER);
          return ts.factory.updateTemplateSpan(span, newExpr, newLit);
        });
        return ts.factory.updateTemplateExpression(
          current,
          ts.factory.createTemplateHead(STR_PLACEHOLDER),
          newSpans,
        );
      }

      if (ts.isPropertyAccessExpression(current)) {
        const keepProp = isOnImportedBinding(
          current.expression,
          importedBindings,
          localBindings,
        );
        const newExpr = ts.visitNode(
          current.expression,
          visit,
        ) as ts.Expression;
        const newName = keepProp
          ? current.name
          : ts.factory.createIdentifier(PROP_PLACEHOLDER);
        if (current.questionDotToken) {
          return ts.factory.createPropertyAccessChain(
            newExpr,
            current.questionDotToken,
            newName,
          );
        }
        return ts.factory.createPropertyAccessExpression(newExpr, newName);
      }

      if (ts.isPropertyAssignment(current)) {
        const newName = ts.isComputedPropertyName(current.name)
          ? (ts.visitNode(current.name, visit) as ts.PropertyName)
          : current.name;
        const newInit = ts.visitNode(
          current.initializer,
          visit,
        ) as ts.Expression;
        return ts.factory.updatePropertyAssignment(current, newName, newInit);
      }

      if (
        ts.isShorthandPropertyAssignment(current) &&
        !current.objectAssignmentInitializer
      ) {
        const renamed = localBindings.get(current.name.text);
        if (renamed) {
          return ts.factory.createPropertyAssignment(
            current.name,
            ts.factory.createIdentifier(renamed),
          );
        }
        return current;
      }

      if (ts.isObjectBindingPattern(current)) {
        const newElements = current.elements.map((el) => {
          const newPropName = el.propertyName
            ? ts.isComputedPropertyName(el.propertyName)
              ? (ts.visitNode(el.propertyName, visit) as ts.PropertyName)
              : el.propertyName
            : ts.isIdentifier(el.name) && localBindings.has(el.name.text)
              ? el.name
              : undefined;
          const newName = ts.visitNode(el.name, visit) as ts.BindingName;
          const newInit = el.initializer
            ? (ts.visitNode(el.initializer, visit) as ts.Expression)
            : undefined;
          return ts.factory.updateBindingElement(
            el,
            el.dotDotDotToken,
            newPropName,
            newName,
            newInit,
          );
        });
        return ts.factory.updateObjectBindingPattern(current, newElements);
      }

      if (ts.isLabeledStatement(current)) {
        const newStmt = ts.visitNode(current.statement, visit) as ts.Statement;
        return ts.factory.updateLabeledStatement(
          current,
          current.label,
          newStmt,
        );
      }

      if (ts.isBreakOrContinueStatement(current)) {
        return current;
      }

      if (ts.isIdentifier(current)) {
        const renamed = localBindings.get(current.text);
        if (renamed) {
          return ts.factory.createIdentifier(renamed);
        }
        return current;
      }

      return ts.visitEachChild(current, visit, context);
    };

    return (root) => ts.visitNode(root, visit) as ts.ConciseBody;
  };

  const result = ts.transform(node.body, [transformer]);
  try {
    const transformedBody = result.transformed[0];
    const printer = ts.createPrinter({ removeComments: true });
    const printed = printer.printNode(
      ts.EmitHint.Unspecified,
      transformedBody,
      sourceFile,
    );
    const tokenList = scanPrintedTokens(printed);
    const normalized = tokenList.join(" ");
    const hash = crypto
      .createHash("sha256")
      .update(normalized, "utf8")
      .digest("hex");
    const tokens = buildTokenMultiset(tokenList);

    return { normalized, hash, tokens };
  } finally {
    result.dispose();
  }
}
