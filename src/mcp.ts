import path from "node:path";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { formatZodError } from "./config.js";
import {
  findExisting,
  getTaskContext,
  TaskContextInputSchema,
} from "./context/pack.js";
import { runGate } from "./gate/run.js";
import {
  declareIntent,
  DeclareIntentInputSchema,
  recordWrite,
  widenScope,
} from "./session.js";

const FindExistingInputSchema = z.strictObject({
  description: z.string(),
});

const FilePathInputSchema = z.strictObject({
  file: z.string().trim().min(1),
});

export const MCP_TOOLS: readonly Tool[] = [
  {
    name: "get_task_context",
    description:
      "Call before editing to get a compact task context pack: relevant files, callees, existing helpers, invariants, patterns, do-not-touch globs, and the test command.",
    inputSchema: {
      type: "object",
      properties: {
        task: { type: "string" },
        hints: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  },
  {
    name: "find_existing",
    description:
      "Search for existing exported functions that match a short description so you can call one instead of writing a duplicate.",
    inputSchema: {
      type: "object",
      properties: {
        description: { type: "string" },
      },
      required: ["description"],
      additionalProperties: false,
    },
  },
  {
    name: "declare_intent",
    description:
      "Call before editing to write the intent file under .brain/intents/ and open an edit session. Rejects vague sentences and opens no session on failure.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        task: { type: "string" },
        scope: {
          type: "array",
          items: { type: "string" },
        },
        must_be_true: {
          type: "array",
          items: { type: "string" },
        },
        must_remain_false: {
          type: "array",
          items: { type: "string" },
        },
        linked_invariants: {
          type: "array",
          items: { type: "string" },
        },
      },
      required: ["scope", "must_be_true", "must_remain_false"],
      additionalProperties: false,
    },
  },
  {
    name: "widen_scope",
    description:
      "Add a file to the active edit session if it is not denied and is connected to declared files via imports or is a sibling test.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "record_write",
    description:
      "Advisory check before writing a file; refuses paths outside the active session's declared files and intent file.",
    inputSchema: {
      type: "object",
      properties: {
        file: { type: "string" },
      },
      required: ["file"],
      additionalProperties: false,
    },
  },
  {
    name: "request_done",
    description:
      "Run the Codebase Brain gate on the real git diff and execute invariant and repo tests itself. Takes no arguments; passes and writes a stamp only if every check succeeds.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
];

const KNOWN_TOOL_NAMES = new Set<string>(MCP_TOOLS.map((tool) => tool.name));

function toOneLineMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = raw.replace(/\r?\n/g, " ").trim();
  return cleaned.length > 0 ? cleaned : "Unexpected error";
}

function toToolResult<T extends { ok: boolean }>(payload: T): CallToolResult {
  const result: CallToolResult = {
    content: [
      {
        type: "text",
        text: JSON.stringify(payload),
      },
    ],
  };
  if (!payload.ok) {
    result.isError = true;
  }
  return result;
}

export interface BrainMcpServerHandle {
  server: Server;
  waitForIdle: () => Promise<void>;
}

export function createBrainMcpServer(repoRoot: string): BrainMcpServerHandle {
  const resolvedRoot = path.resolve(repoRoot);

  const server = new Server(
    {
      name: "codebase-brain",
      version: "0.1.0",
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  let queue: Promise<void> = Promise.resolve();
  let pendingRequests = 0;
  const idleWaiters: Array<() => void> = [];

  function notifyIfIdle(): void {
    if (pendingRequests === 0) {
      while (idleWaiters.length > 0) {
        const resolve = idleWaiters.shift();
        resolve?.();
      }
    }
  }

  function enqueue<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = queue.then(fn, fn);
    queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function waitForIdle(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (pendingRequests === 0) {
      await queue;
      return;
    }
    await new Promise<void>((resolve) => {
      idleWaiters.push(resolve);
    });
    await queue;
  }

  async function executeTool(
    name: string,
    rawArgs: unknown,
  ): Promise<CallToolResult> {
    const args = rawArgs === undefined ? {} : rawArgs;

    switch (name) {
      case "get_task_context": {
        const parsed = TaskContextInputSchema.safeParse(args);
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: formatZodError(parsed.error),
          });
        }
        return toToolResult(getTaskContext(resolvedRoot, parsed.data));
      }

      case "find_existing": {
        const parsed = FindExistingInputSchema.safeParse(args);
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: formatZodError(parsed.error),
          });
        }
        return toToolResult(findExisting(resolvedRoot, parsed.data.description));
      }

      case "declare_intent": {
        const parsed = DeclareIntentInputSchema.safeParse(args);
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: formatZodError(parsed.error),
          });
        }
        return toToolResult(await declareIntent(resolvedRoot, parsed.data));
      }

      case "widen_scope": {
        const parsed = FilePathInputSchema.safeParse(args);
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: formatZodError(parsed.error),
          });
        }
        return toToolResult(widenScope(resolvedRoot, parsed.data.file));
      }

      case "record_write": {
        const parsed = FilePathInputSchema.safeParse(args);
        if (!parsed.success) {
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: formatZodError(parsed.error),
          });
        }
        return toToolResult(recordWrite(resolvedRoot, parsed.data.file));
      }

      case "request_done": {
        if (
          rawArgs !== undefined &&
          (typeof rawArgs !== "object" ||
            rawArgs === null ||
            Array.isArray(rawArgs))
        ) {
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: "request_done takes no arguments",
          });
        }
        return toToolResult(await runGate(resolvedRoot));
      }

      default:
        throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    pendingRequests += 1;
    try {
      return {
        tools: [...MCP_TOOLS],
      };
    } finally {
      pendingRequests -= 1;
      notifyIfIdle();
    }
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: rawArgs } = request.params;
    if (!KNOWN_TOOL_NAMES.has(name)) {
      throw new McpError(ErrorCode.InvalidParams, `Unknown tool: ${name}`);
    }

    pendingRequests += 1;
    try {
      return await enqueue(async () => {
        try {
          return await executeTool(name, rawArgs);
        } catch (err: unknown) {
          if (err instanceof McpError) {
            throw err;
          }
          const message = toOneLineMessage(err);
          process.stderr.write(`mcp error (${name}): ${message}\n`);
          return toToolResult({
            ok: false,
            code: "config_invalid",
            error: message,
          });
        }
      });
    } finally {
      pendingRequests -= 1;
      notifyIfIdle();
    }
  });

  return { server, waitForIdle };
}

export async function startMcpServer(repoRoot: string): Promise<void> {
  const { server, waitForIdle } = createBrainMcpServer(repoRoot);
  const transport = new StdioServerTransport();

  await server.connect(transport);

  await new Promise<void>((resolve) => {
    let closed = false;
    const shutdown = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      void waitForIdle()
        .catch(() => undefined)
        .then(() => server.close())
        .catch(() => undefined)
        .finally(resolve);
    };

    transport.onclose = () => {
      if (!closed) {
        closed = true;
        resolve();
      }
    };

    process.stdin.once("end", shutdown);
    process.stdin.once("close", shutdown);
  });
}
