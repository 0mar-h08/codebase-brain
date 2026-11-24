import fs from "node:fs";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const GATE_BLOCK_CODES = [
  "vague_intent",
  "undeclared_file",
  "duplicate_of",
  "intent_missing",
  "invariant_failed",
  "tests_not_run",
  "tests_failed",
] as const;

export type GateBlockCode = (typeof GATE_BLOCK_CODES)[number];

export function normalizePath(input: string): string {
  let normalized = input.replace(/\\/g, "/").replace(/\/+/g, "/");
  normalized = normalized.replace(/^(?:\.\/)+/, "");
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export const IdSchema = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);

export const NormalizedPathSchema = z
  .string()
  .trim()
  .min(1)
  .transform(normalizePath)
  .refine((value) => value.length > 0, {
    message: "Path cannot be empty",
  });

export const CommandSchema = z.array(z.string().min(1)).min(1);

export const GateBlockCodeSchema = z.enum(GATE_BLOCK_CODES);

const TestConfigSchema = z.strictObject({
  command: CommandSchema,
});

const DuplicateConfigSchema = z.strictObject({
  block_at: z.number().min(0).max(1),
  ignore: z
    .array(NormalizedPathSchema)
    .default(["**/*.test.ts", "**/*.spec.ts"]),
});

const GateConfigSchema = z.strictObject({
  block: z.array(GateBlockCodeSchema).min(1),
});

const ScopeConfigSchema = z.strictObject({
  deny: z.array(NormalizedPathSchema).default([]),
});

const CompilerConfigSchema = z.strictObject({
  tsconfig: NormalizedPathSchema.default("tsconfig.json"),
});

export const BrainConfigSchema = z.strictObject({
  language: z.literal("typescript"),
  test: TestConfigSchema,
  duplicate: DuplicateConfigSchema,
  gate: GateConfigSchema,
  scope: ScopeConfigSchema.default({ deny: [] }),
  compiler: CompilerConfigSchema.default({ tsconfig: "tsconfig.json" }),
});

export type BrainConfig = z.infer<typeof BrainConfigSchema>;

export const IntentSchema = z.strictObject({
  id: IdSchema,
  scope: z.array(NormalizedPathSchema).min(1),
  must_be_true: z.array(z.string().trim().min(1)).min(1),
  must_remain_false: z.array(z.string().trim().min(1)).min(1),
  linked_invariants: z.array(z.string().trim().min(1)).default([]),
  status: z.literal("active"),
});

export type Intent = z.infer<typeof IntentSchema>;

export const InvariantSchema = z.strictObject({
  id: IdSchema,
  scope: z.array(NormalizedPathSchema).min(1),
  statement: z.string().trim().min(1),
  test: TestConfigSchema,
  severity: z.literal("block"),
});

export type Invariant = z.infer<typeof InvariantSchema>;

export const PatternSchema = z.strictObject({
  id: IdSchema,
  statement: z.string().trim().min(1),
  exemplars: z.array(NormalizedPathSchema).min(1),
});

export type Pattern = z.infer<typeof PatternSchema>;

export const SessionSchema = z.strictObject({
  id: IdSchema,
  declared_files: z.array(NormalizedPathSchema).min(1),
  intent_path: NormalizedPathSchema,
  opened_at: z.string().trim().min(1),
});

export type Session = z.infer<typeof SessionSchema>;

export const StampDuplicateSchema = z.strictObject({
  file: NormalizedPathSchema,
  match: z.strictObject({
    file: NormalizedPathSchema,
    name: z.string().trim().min(1),
  }),
});

export const StampTestRecordSchema = z.strictObject({
  command: CommandSchema,
  exit_code: z.number().int(),
  ran_at: z.string().trim().min(1),
});

export const StampSchema = z.strictObject({
  sha: z.string().trim().min(1),
  intent_id: IdSchema,
  files: z.array(NormalizedPathSchema),
  duplicates: z.array(StampDuplicateSchema),
  tests: z.array(StampTestRecordSchema).min(1),
  result: z.literal("pass"),
});

export type Stamp = z.infer<typeof StampSchema>;

export type ConfigLoadResult =
  | { ok: true; config: BrainConfig }
  | { ok: false; code: "config_invalid"; error: string };

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const loc =
        issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      return `${loc}: ${issue.message}`;
    })
    .join("; ");
}

export function parseConfigYaml(yamlText: string): ConfigLoadResult {
  let raw: unknown;
  try {
    raw = parseYaml(yamlText);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: `Invalid YAML: ${message}`,
    };
  }

  const parsed = BrainConfigSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      ok: false,
      code: "config_invalid",
      error: formatZodError(parsed.error),
    };
  }

  return { ok: true, config: parsed.data };
}

export function loadConfig(repoRoot: string): ConfigLoadResult {
  const configPath = path.join(repoRoot, "brain.config.yaml");
  let yamlText: string;
  try {
    yamlText = fs.readFileSync(configPath, "utf8");
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      ok: false,
      code: "config_invalid",
      error: `Could not read brain.config.yaml: ${message}`,
    };
  }

  return parseConfigYaml(yamlText);
}