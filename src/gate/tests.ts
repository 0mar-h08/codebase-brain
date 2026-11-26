import { spawn } from "node:child_process";
import path from "node:path";

export const DEFAULT_TEST_TIMEOUT_MS = 10 * 60 * 1000;
export const TIMEOUT_GRACE_MS = 5_000;
export const OUTPUT_TAIL_LINES = 40;
const MAX_LINE_LENGTH = 64 * 1024;
const UNSAFE_WINDOWS_CMD_CHARS = /[&|<>^%"\r\n]/;

export type CommandRunResult =
  | {
      status: "ran";
      command: string[];
      exitCode: number;
      ranAt: string;
      output: string;
      timedOut: boolean;
    }
  | {
      status: "not_run";
      command: string[];
      ranAt: string;
      reason: string;
    };

class RollingOutputBuffer {
  private readonly maxLines: number;
  private readonly maxLineLength: number;
  private readonly lines: string[] = [];
  private partial = "";

  constructor(maxLines = OUTPUT_TAIL_LINES, maxLineLength = MAX_LINE_LENGTH) {
    this.maxLines = maxLines;
    this.maxLineLength = maxLineLength;
  }

  append(chunk: string): void {
    const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    const parts = normalized.split("\n");

    this.partial += parts[0];
    if (this.partial.length > this.maxLineLength) {
      this.partial = this.partial.slice(-this.maxLineLength);
    }

    if (parts.length > 1) {
      this.pushLine(this.partial);
      for (let i = 1; i < parts.length - 1; i += 1) {
        const line = parts[i];
        this.pushLine(
          line.length > this.maxLineLength
            ? line.slice(-this.maxLineLength)
            : line,
        );
      }
      const tail = parts[parts.length - 1];
      this.partial =
        tail.length > this.maxLineLength
          ? tail.slice(-this.maxLineLength)
          : tail;
    }
  }

  private pushLine(line: string): void {
    this.lines.push(line);
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines);
    }
  }

  toString(): string {
    const out = [...this.lines];
    if (this.partial.length > 0) {
      out.push(this.partial);
    }
    if (out.length > this.maxLines) {
      return out.slice(-this.maxLines).join("\n");
    }
    return out.join("\n");
  }
}

function needsWindowsCmdWrapper(executable: string): boolean {
  if (process.platform !== "win32") {
    return false;
  }
  const lower = executable.toLowerCase();
  const base = path.win32.basename(lower);
  return (
    base === "npm" ||
    base === "npx" ||
    base === "pnpm" ||
    base === "yarn" ||
    lower.endsWith(".cmd") ||
    lower.endsWith(".bat")
  );
}

function killProcessTree(pid: number | undefined, force = false): void {
  if (pid === undefined) {
    return;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn("taskkill", ["/pid", String(pid), "/t", "/f"], {
        shell: false,
        stdio: "ignore",
        windowsHide: true,
      });
      killer.on("error", () => {
        // Ignore taskkill errors (e.g. process already exited)
      });
      killer.unref();
    } catch {
      // Ignore spawn errors for taskkill
    }
    return;
  }

  const signal = force ? "SIGKILL" : "SIGTERM";
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Process already exited
    }
  }
}

export function runTestCommand(
  repoRoot: string,
  command: readonly string[],
  options: { timeoutMs?: number } = {},
): Promise<CommandRunResult> {
  const ranAt = new Date().toISOString();
  const cmdList = [...command];

  if (cmdList.length === 0) {
    return Promise.resolve({
      status: "not_run",
      command: cmdList,
      ranAt,
      reason: "Command is empty",
    });
  }

  let spawnExe = cmdList[0];
  let spawnArgs = cmdList.slice(1);
  const usedWindowsCmdWrapper = needsWindowsCmdWrapper(cmdList[0]);

  if (usedWindowsCmdWrapper) {
    for (const part of cmdList) {
      if (UNSAFE_WINDOWS_CMD_CHARS.test(part)) {
        return Promise.resolve({
          status: "not_run",
          command: cmdList,
          ranAt,
          reason: `Refused unsafe Windows cmd.exe argument: ${part}`,
        });
      }
    }
    spawnExe = process.env.ComSpec ?? "cmd.exe";
    spawnArgs = ["/d", "/s", "/c", ...cmdList];
  }

  const childEnv: NodeJS.ProcessEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  const timeoutMs = options.timeoutMs ?? DEFAULT_TEST_TIMEOUT_MS;

  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spawnExe, spawnArgs, {
        cwd: path.resolve(repoRoot),
        shell: false,
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
      });
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      resolve({
        status: "not_run",
        command: cmdList,
        ranAt,
        reason: message,
      });
      return;
    }

    const buffer = new RollingOutputBuffer(OUTPUT_TAIL_LINES, MAX_LINE_LENGTH);
    let settled = false;
    let timedOut = false;
    let graceTimer: NodeJS.Timeout | undefined;

    const clearTimers = (): void => {
      clearTimeout(timer);
      if (graceTimer !== undefined) {
        clearTimeout(graceTimer);
        graceTimer = undefined;
      }
    };

    const timer = setTimeout(() => {
      timedOut = true;
      buffer.append(`\nCommand timed out after ${timeoutMs}ms`);
      killProcessTree(child.pid, false);
      try {
        child.kill("SIGTERM");
      } catch {
        // Ignore if already dead
      }

      graceTimer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        killProcessTree(child.pid, true);
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({
          status: "ran",
          command: cmdList,
          exitCode: 124,
          ranAt,
          output: buffer.toString(),
          timedOut: true,
        });
      }, TIMEOUT_GRACE_MS);
      graceTimer.unref();
    }, timeoutMs);
    timer.unref();

    child.stdout.on("data", (chunk: Buffer) => {
      buffer.append(chunk.toString("utf8"));
    });
    child.stderr.on("data", (chunk: Buffer) => {
      buffer.append(chunk.toString("utf8"));
    });

    child.on("error", (err) => {
      clearTimers();
      if (settled) {
        return;
      }
      settled = true;
      resolve({
        status: "not_run",
        command: cmdList,
        ranAt,
        reason: err.message,
      });
    });

    child.on("close", (code) => {
      clearTimers();
      if (settled) {
        return;
      }
      settled = true;
      const output = buffer.toString();
      if (
        usedWindowsCmdWrapper &&
        !timedOut &&
        (code === 9009 || (code === 1 && /is not recognized/i.test(output)))
      ) {
        resolve({
          status: "not_run",
          command: cmdList,
          ranAt,
          reason: output.trim() || `Command not found (exit ${code})`,
        });
        return;
      }
      const exitCode = timedOut ? 124 : (code ?? 1);
      resolve({
        status: "ran",
        command: cmdList,
        exitCode,
        ranAt,
        output,
        timedOut,
      });
    });
  });
}
