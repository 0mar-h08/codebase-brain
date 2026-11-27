import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { parse as parseYaml } from "yaml";
import {
  type BrainConfig,
  formatZodError,
  type Intent,
  IntentSchema,
  type Invariant,
  InvariantSchema,
  loadConfig,
  normalizePath,
  parseConfigYaml,
  SessionSchema,
  StampSchema,
} from "../config.js";
import {
  deserializeTokens,
  type DuplicateFunctionInfo,
  findDuplicate,
} from "../dupes/score.js";
import { matchesAnyGlob } from "../glob.js";
import { buildIndex, extractFunctions } from "../index/build.js";
import { allFunctions } from "../index/query.js";
import { loadInvariants } from "../intent/load.js";
import { checkIntentSentences } from "../intent/vague.js";
import {
  exportBaselineSnapshot,
  getGitDiff,
  isIndexableTsFile,
  listDirectYamlFilesAtRef,
  readFileAtRef,
} from "./git.js";
import { runTestCommand } from "./tests.js";

export interface GateSummary {
  intent: string;
  files: string;
  copies: string;
  tests: string;
}

export type GateFailure =
  | { ok: false; code: "config_invalid"; error: string }
  | { ok: false; code: "intent_missing" }
  | { ok: false; code: "vague_intent"; sentence: string }
  | { ok: false; code: "undeclared_file"; file: string }
  | {
      ok: false;
      code: "duplicate_of";
      file: string;
      match: { file: string; name: string };
    }
  | { ok: false; code: "invariant_failed"; id: string; output: string }
  | { ok: false; code: "tests_failed"; output: string }
  | { ok: false; code: "tests_not_run"; command: string[] };

export type GateResult =
  | { ok: true; summary: GateSummary }
  | GateFailure;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isDirectIntentFile(filePath: string): boolean {
  if (
    !filePath.startsWith(".brain/intents/") ||
    !filePath.endsWith(".yaml")
  ) {
    return false;
  }
  const rest = filePath.slice(".brain/intents/".length);
  return rest.length > ".yaml".length && !rest.includes("/");
}

export function collectCiDeclaredFiles(
  repoRoot: string,
  intent: Intent,
  intentPath: string,
): Set<string> {
  const declared = new Set<string>([intentPath]);

  for (const scoped of intent.scope) {
    declared.add(scoped);
    if (
      scoped.endsWith(".ts") &&
      !scoped.endsWith(".test.ts") &&
      !scoped.endsWith(".spec.ts") &&
      !/\.d\.[cm]?ts$/i.test(scoped)
    ) {
      const stem = scoped.slice(0, -".ts".length);
      for (const suffix of [".test.ts", ".spec.ts"]) {
        const sibling = `${stem}${suffix}`;
        if (fs.existsSync(path.resolve(repoRoot, sibling))) {
          declared.add(sibling);
        }
      }
    }
  }

  return declared;
}

function loadIntentFromPath(
  repoRoot: string,
  intentPath: string,
):
  | { ok: true; intent: Intent }
  | { ok: false; code: "intent_missing" }
  | { ok: false; code: "config_invalid"; error: string } {
  const absPath = path.resolve(repoRoot, intentPath);
  let yamlText: string;
  try {
    yamlText = fs.readFileSync(absPath, "utf8");
  } catch (err: unknown) {
    const code =
      typeof err === "object" && err !== null && "code" in err
        ? (err as { code?: string }).code
        : undefined;
    if (code === "ENOENT") {
      return { ok: false, code: "intent_missing" };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: `Could not read ${intentPath}: ${message}`,
    };
  }

  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid YAML in ${intentPath}: ${message}`,
    };
  }

  const parsed = IntentSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid intent ${intentPath}: ${formatZodError(parsed.error)}`,
    };
  }

  const fileName = path.posix.basename(normalizePath(intentPath));
  if (fileName.endsWith(".yaml")) {
    const expectedId = fileName.slice(0, -".yaml".length);
    if (parsed.data.id !== expectedId) {
      return {
        ok: false,
        code: "config_invalid",
        error: `Intent ${intentPath} id "${parsed.data.id}" does not match filename "${fileName}"`,
      };
    }
  }

  return { ok: true, intent: parsed.data };
}

async function loadInvariantsAtRef(
  repoRoot: string,
  ref: string,
): Promise<
  | { ok: true; items: Invariant[] }
  | { ok: false; code: "config_invalid"; error: string }
> {
  const listRes = await listDirectYamlFilesAtRef(
    repoRoot,
    ref,
    ".brain/invariants",
  );
  if (!listRes.ok) {
    return { ok: false, code: "config_invalid", error: listRes.error };
  }

  const items: Invariant[] = [];
  for (const relFile of listRes.files) {
    const readRes = await readFileAtRef(repoRoot, ref, relFile);
    if (!readRes.ok) {
      return { ok: false, code: "config_invalid", error: readRes.error };
    }

    let raw: unknown;
    try {
      raw = parseYaml(readRes.content);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: "config_invalid",
        error: `${relFile}: Invalid YAML: ${message}`,
      };
    }

    const parsed = InvariantSchema.safeParse(raw);
    if (!parsed.success) {
      return {
        ok: false,
        code: "config_invalid",
        error: `${relFile}: ${formatZodError(parsed.error)}`,
      };
    }

    const fileName = path.posix.basename(relFile);
    const expectedId = fileName.slice(0, -".yaml".length);
    if (parsed.data.id !== expectedId) {
      return {
        ok: false,
        code: "config_invalid",
        error: `${relFile}: id "${parsed.data.id}" does not match filename "${fileName}"`,
      };
    }

    items.push(parsed.data);
  }

  return { ok: true, items };
}

async function checkDuplicatesAgainstBaseline(
  repoRoot: string,
  baselineRef: string,
  configYamlText: string,
  tsconfigPath: string,
  blockAt: number,
  ignoreGlobs: readonly string[],
  candidateFiles: readonly string[],
): Promise<
  | { ok: true }
  | { ok: false; code: "config_invalid"; error: string }
  | {
      ok: false;
      code: "duplicate_of";
      file: string;
      match: { file: string; name: string };
    }
> {
  if (candidateFiles.length === 0) {
    return { ok: true };
  }

  const workingCandidatesByFile: Array<{
    relFile: string;
    functions: ReturnType<typeof extractFunctions>;
  }> = [];
  let totalWorkingFunctions = 0;

  for (const relFile of candidateFiles) {
    const absFile = path.resolve(repoRoot, relFile);
    let text: string;
    try {
      text = fs.readFileSync(absFile, "utf8");
    } catch {
      continue;
    }

    const sourceFile = ts.createSourceFile(
      absFile,
      text,
      ts.ScriptTarget.Latest,
      false,
    );
    const extracted = extractFunctions(sourceFile);
    if (extracted.length > 0) {
      workingCandidatesByFile.push({ relFile, functions: extracted });
      totalWorkingFunctions += extracted.length;
    }
  }

  if (totalWorkingFunctions === 0) {
    return { ok: true };
  }

  let baselineFunctions: DuplicateFunctionInfo[] = [];
  const baselineExactKeys = new Set<string>();

  const snapshotDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "brain-gate-baseline-"),
  );
  try {
    const snapRes = await exportBaselineSnapshot(
      repoRoot,
      baselineRef,
      snapshotDir,
    );
    if (!snapRes.ok) {
      return { ok: false, code: "config_invalid", error: snapRes.error };
    }

    fs.writeFileSync(
      path.join(snapshotDir, "brain.config.yaml"),
      configYamlText,
      "utf8",
    );

    const normalizedTsconfig = normalizePath(tsconfigPath);
    const snapTsconfig = path.resolve(snapshotDir, normalizedTsconfig);
    if (!fs.existsSync(snapTsconfig)) {
      return {
        ok: false,
        code: "config_invalid",
        error: `Baseline snapshot at ${baselineRef} is missing tsconfig "${normalizedTsconfig}"`,
      };
    }

    try {
      buildIndex(snapshotDir);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: "config_invalid",
        error: `Failed to build baseline duplicate index: ${message}`,
      };
    }

    baselineFunctions = allFunctions(snapshotDir).map((fn) => {
      const hash = fn.norm_hash ?? "";
      baselineExactKeys.add(`${fn.file}\0${fn.name}\0${hash}`);
      return {
        file: fn.file,
        name: fn.name,
        hash,
        tokens: deserializeTokens(fn.tokens ?? "[]"),
      };
    });
  } finally {
    fs.rmSync(snapshotDir, { recursive: true, force: true });
  }

  for (const { relFile, functions } of workingCandidatesByFile) {
    for (const fn of functions) {
      const exactKey = `${relFile}\0${fn.name}\0${fn.norm_hash}`;
      if (baselineExactKeys.has(exactKey)) {
        continue;
      }

      const candidate: DuplicateFunctionInfo = {
        file: relFile,
        name: fn.name,
        hash: fn.norm_hash,
        tokens: deserializeTokens(fn.tokens),
      };

      const match = findDuplicate(candidate, baselineFunctions, {
        blockAt,
        ignoreGlobs,
      });
      if (match !== null) {
        return {
          ok: false,
          code: "duplicate_of",
          file: relFile,
          match: { file: match.file, name: match.name },
        };
      }
    }
  }

  return { ok: true };
}

export async function runGate(
  repoRoot: string,
  opts?: { base?: string },
): Promise<GateResult> {
  const resolvedRoot = path.resolve(repoRoot);

  // Compute baseline ref and diff first so rules come from the baseline ref, not the diff under judgment.
  const gitResult = await getGitDiff(resolvedRoot, { base: opts?.base });
  if (!gitResult.ok) {
    return { ok: false, code: "config_invalid", error: gitResult.error };
  }
  const { headSha, baselineRef, changedFiles } = gitResult;
  const changedPaths = changedFiles.map((f) => f.path);

  // Step 1: load config from baseline ref (with first-adoption fallback to working tree)
  let config: BrainConfig;
  let configYamlText: string;
  let usingBaselineRules = true;

  const baselineConfigRead = await readFileAtRef(
    resolvedRoot,
    baselineRef,
    "brain.config.yaml",
  );
  if (baselineConfigRead.ok) {
    const parsedConfig = parseConfigYaml(baselineConfigRead.content);
    if (!parsedConfig.ok) {
      return { ok: false, code: "config_invalid", error: parsedConfig.error };
    }
    config = parsedConfig.config;
    configYamlText = baselineConfigRead.content;
  } else if (baselineConfigRead.missing) {
    // First-adoption exception: baseline has no brain.config.yaml, so fall back to working-tree config and invariants.
    usingBaselineRules = false;
    const configResult = loadConfig(resolvedRoot);
    if (!configResult.ok) {
      return { ok: false, code: "config_invalid", error: configResult.error };
    }
    config = configResult.config;
    configYamlText = fs.readFileSync(
      path.join(resolvedRoot, "brain.config.yaml"),
      "utf8",
    );
  } else {
    return {
      ok: false,
      code: "config_invalid",
      error: baselineConfigRead.error,
    };
  }

  // Step 3: find the intent (session if present, otherwise CI mode)
  const sessionPath = path.join(resolvedRoot, ".brain", "cache", "session.json");
  let hasSession = false;
  let intentPath: string;
  let declaredFiles = new Set<string>();

  if (fs.existsSync(sessionPath)) {
    hasSession = true;
    let rawSession: unknown;
    try {
      rawSession = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: "config_invalid",
        error: `Invalid session.json: ${message}`,
      };
    }

    const parsedSession = SessionSchema.safeParse(rawSession);
    if (!parsedSession.success) {
      return {
        ok: false,
        code: "config_invalid",
        error: `Invalid session.json: ${formatZodError(parsedSession.error)}`,
      };
    }

    intentPath = parsedSession.data.intent_path;
    declaredFiles = new Set<string>(parsedSession.data.declared_files);
  } else {
    const diffIntents = changedFiles.filter(
      (f) => f.status !== "deleted" && isDirectIntentFile(f.path),
    );
    if (diffIntents.length !== 1) {
      return { ok: false, code: "intent_missing" };
    }
    intentPath = diffIntents[0].path;
  }

  // Step 4: load and vague-check the intent on disk
  const intentLoad = loadIntentFromPath(resolvedRoot, intentPath);
  if (!intentLoad.ok) {
    return intentLoad;
  }
  const intent = intentLoad.intent;

  if (!hasSession) {
    declaredFiles = collectCiDeclaredFiles(resolvedRoot, intent, intentPath);
  }

  const vagueResult = checkIntentSentences(resolvedRoot, intent.scope, [
    ...intent.must_be_true,
    ...intent.must_remain_false,
  ]);
  if (!vagueResult.ok) {
    return {
      ok: false,
      code: "vague_intent",
      sentence: vagueResult.sentence,
    };
  }

  // Step 5: undeclared_file (baseline scope.deny always blocks first, even if declared)
  for (const changedPath of changedPaths) {
    if (matchesAnyGlob(changedPath, config.scope.deny)) {
      return { ok: false, code: "undeclared_file", file: changedPath };
    }
  }
  for (const changedPath of changedPaths) {
    if (changedPath !== intentPath && !declaredFiles.has(changedPath)) {
      return { ok: false, code: "undeclared_file", file: changedPath };
    }
  }

  // Step 6: duplicate_of
  const candidateTsFiles = changedFiles
    .filter(
      (f) =>
        f.status !== "deleted" &&
        isIndexableTsFile(f.path) &&
        !matchesAnyGlob(f.path, config.duplicate.ignore),
    )
    .map((f) => f.path);

  const dupResult = await checkDuplicatesAgainstBaseline(
    resolvedRoot,
    baselineRef,
    configYamlText,
    config.compiler.tsconfig,
    config.duplicate.block_at,
    config.duplicate.ignore,
    candidateTsFiles,
  );
  if (!dupResult.ok) {
    return dupResult;
  }

  // Step 7: intent file must be in the diff
  const intentInDiff = changedFiles.some(
    (f) => f.path === intentPath && f.status !== "deleted",
  );
  if (!intentInDiff) {
    return { ok: false, code: "intent_missing" };
  }

  // Step 8: invariant tests (from baseline ref, or working tree only in first-adoption fallback)
  let invariants: Invariant[];
  if (usingBaselineRules) {
    const baselineInvariants = await loadInvariantsAtRef(
      resolvedRoot,
      baselineRef,
    );
    if (!baselineInvariants.ok) {
      return baselineInvariants;
    }
    invariants = baselineInvariants.items;
  } else {
    // First-adoption exception: baseline had no brain.config.yaml, so load working-tree invariants.
    const workingInvariants = loadInvariants(resolvedRoot);
    if (!workingInvariants.ok) {
      return {
        ok: false,
        code: "config_invalid",
        error: `${workingInvariants.file}: ${workingInvariants.error}`,
      };
    }
    invariants = workingInvariants.items;
  }

  const overlappingInvariants = invariants
    .filter((inv) =>
      changedPaths.some((p) => matchesAnyGlob(p, inv.scope)),
    )
    .sort((a, b) => compareStrings(a.id, b.id));

  const ranTests: Array<{
    command: string[];
    exit_code: number;
    ran_at: string;
  }> = [];

  for (const inv of overlappingInvariants) {
    const invRun = await runTestCommand(resolvedRoot, inv.test.command);
    if (invRun.status === "not_run") {
      return { ok: false, code: "tests_not_run", command: invRun.command };
    }
    if (invRun.exitCode !== 0) {
      return {
        ok: false,
        code: "invariant_failed",
        id: inv.id,
        output: invRun.output,
      };
    }
    ranTests.push({
      command: invRun.command,
      exit_code: invRun.exitCode,
      ran_at: invRun.ranAt,
    });
  }

  // Step 9: main test command
  const mainRun = await runTestCommand(resolvedRoot, config.test.command);
  if (mainRun.status === "not_run") {
    return { ok: false, code: "tests_not_run", command: mainRun.command };
  }
  if (mainRun.exitCode !== 0) {
    return { ok: false, code: "tests_failed", output: mainRun.output };
  }
  ranTests.push({
    command: mainRun.command,
    exit_code: mainRun.exitCode,
    ran_at: mainRun.ranAt,
  });

  // Step 10: write stamp and return summary
  const stampParsed = StampSchema.safeParse({
    sha: headSha,
    intent_id: intent.id,
    files: [...changedPaths],
    duplicates: [],
    tests: ranTests,
    result: "pass",
  });
  if (!stampParsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid stamp: ${formatZodError(stampParsed.error)}`,
    };
  }

  const stampPath = path.join(
    resolvedRoot,
    ".brain",
    "cache",
    "stamps",
    `${headSha}.json`,
  );
  fs.mkdirSync(path.dirname(stampPath), { recursive: true });
  fs.writeFileSync(
    stampPath,
    `${JSON.stringify(stampParsed.data, null, 2)}\n`,
    "utf8",
  );

  return {
    ok: true,
    summary: {
      intent: intent.must_be_true.join(" "),
      files: changedPaths.join(", "),
      copies: "none",
      tests: `${config.test.command.join(" ")} passed`,
    },
  };
}
