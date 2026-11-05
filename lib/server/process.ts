import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";

export type CommandResult = { code: number | null; stdout: string; stderr: string; timedOut: boolean };

const MAX_CAPTURE = 4 * 1024 * 1024;

/**
 * Run a command to completion. The child gets its own process group so a
 * timeout kills grandchildren too (npm → node → next would otherwise linger).
 */
export function runCommand(
  command: string,
  args: string[],
  options: SpawnOptions & { timeoutMs: number; onOutput?: (stream: "stdout" | "stderr", chunk: string) => void },
): Promise<CommandResult> {
  const { timeoutMs, onOutput, ...spawnOptions } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      ...spawnOptions,
      detached: process.platform !== "win32",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1", ...spawnOptions.env },
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (stdout.length < MAX_CAPTURE) stdout += text;
      onOutput?.("stdout", text);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (stderr.length < MAX_CAPTURE) stderr += text;
      onOutput?.("stderr", text);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr, timedOut });
    });
  });
}

/** Kill a child and everything it spawned. */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  try {
    if (process.platform !== "win32") process.kill(-child.pid, signal);
    else child.kill(signal);
  } catch {
    child.kill(signal);
  }
}

export function npmCommand(): string {
  return process.platform === "win32" ? "npm.cmd" : "npm";
}
