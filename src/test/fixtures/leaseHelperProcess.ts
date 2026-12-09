// Drives the native lease helper over its descriptor protocol, for tests and the test driver.
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

export type Json = Record<string, unknown>;

/** Line-at-a-time reader over a stream; `null` means the stream ended. */
export class LineReader {
  private readonly queued: string[] = [];
  private readonly waiters: Array<(line: string | null) => void> = [];
  private ended = false;

  constructor(stream: Readable) {
    stream.on("error", () => undefined);
    const lines = createInterface({ input: stream });
    lines.on("line", (line) => {
      const waiter = this.waiters.shift();
      if (waiter) waiter(line);
      else this.queued.push(line);
    });
    lines.on("close", () => {
      this.ended = true;
      for (const waiter of this.waiters.splice(0)) waiter(null);
    });
  }

  nextLine(timeoutMs = 10_000): Promise<string | null> {
    const line = this.queued.shift();
    if (line !== undefined) return Promise.resolve(line);
    if (this.ended) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`No line within ${timeoutMs} ms`)), timeoutMs);
      this.waiters.push((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  }

  async next(timeoutMs?: number): Promise<Json | null> {
    const line = await this.nextLine(timeoutMs);
    return line === null ? null : (JSON.parse(line) as Json);
  }
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
}

const exitOf = (child: ChildProcess): Promise<Exit> =>
  new Promise((resolve) => child.on("exit", (code, signal) => resolve({ code, signal })));

const collect = (stream: Readable): Promise<string> =>
  new Promise((resolve) => {
    let text = "";
    stream.on("error", () => undefined);
    stream.on("data", (chunk: Buffer) => (text += chunk.toString()));
    stream.on("close", () => resolve(text));
  });

export interface LockRun {
  pid: number;
  done: Promise<Exit & { output: Json | null }>;
}

/** `lease-helper lock` on an open descriptor, passed to the helper as fd 3. */
export function runLock(helper: string, fd: number, timeoutMs: number, env?: NodeJS.ProcessEnv): LockRun {
  const child = spawn(helper, ["lock", "--fd", "3", "--timeout-ms", String(timeoutMs)], {
    stdio: ["ignore", "pipe", "inherit", fd],
    env: env ?? process.env,
  });
  const output = collect(child.stdout!);
  const exit = exitOf(child);
  const done = Promise.all([exit, output]).then(([result, text]) => ({
    ...result,
    output: text.trim() === "" ? null : (JSON.parse(text.trim().split("\n")[0]) as Json),
  }));
  return { pid: child.pid!, done };
}

export interface Handoff {
  child: ChildProcess;
  report: LineReader;
  stdout: LineReader | null;
  execError: Promise<string>;
  exit: Promise<Exit>;
  grant(): void;
  refuse(): void;
}

/**
 * `lease-helper launch|hold` with the lock as fd 3, report fd 4, permit fd 5 and
 * exec-error fd 6. The program's stdout is the helper's stdout.
 */
export function startHandoff(
  helper: string,
  command: "launch" | "hold",
  lockFd: number,
  program: string[],
  options: { env?: NodeJS.ProcessEnv; programStdout?: "pipe" | "ignore"; timeoutMs?: number; ignoreSigchld?: boolean } = {},
): Handoff {
  const limit = command === "hold" ? ["--timeout-ms", String(options.timeoutMs ?? 60_000)] : [];
  const args = [command, "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", ...limit, "--", ...program];
  // A caller that ignores SIGCHLD passes that disposition on through exec.
  const [file, argv] = options.ignoreSigchld ? ["/bin/sh", ["-c", 'trap "" CHLD; exec "$0" "$@"', helper, ...args]] : [helper, args];
  const child = spawn(
    file,
    argv,
    { stdio: ["ignore", options.programStdout ?? "pipe", "inherit", lockFd, "pipe", "pipe", "pipe"], env: options.env ?? process.env },
  );
  const permit = (child.stdio as unknown[])[5] as Writable;
  permit.on("error", () => undefined);
  return {
    child,
    report: new LineReader((child.stdio as unknown[])[4] as Readable),
    stdout: child.stdout ? new LineReader(child.stdout) : null,
    execError: collect((child.stdio as unknown[])[6] as Readable),
    exit: exitOf(child),
    grant: () => permit.end("g"),
    refuse: () => permit.end(),
  };
}
