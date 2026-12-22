// The real LeaseHost: the packaged lease-helper, the ADB server, ps, lsof and the
// Android SDK on this Mac (macOS arm64 only).
import { findAvd } from "./names.js";
import { spawn, execFile, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { closeSync, createReadStream, existsSync, openSync, realpathSync } from "node:fs";
import { createServer } from "node:net";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { adbDevices, adbShell, consoleAvdName } from "./adbSocket.js";
import type { AdbDevice, ShellResult } from "./adbSocket.js";
import type { Endpoint } from "./endpoint.js";
import { requireExecutable } from "./executable.js";
import { fail } from "./errors.js";
import type { AvdInfo, Binaries, HeldResult, LaunchOutcome, LaunchProgress, LaunchRequest, LeaseHost, LockSection, ProcInfo, PsEntry } from "./host.js";
import type { ProcessIdentity } from "./records.js";
import type { LeaseStore } from "./store.js";

const execFileAsync = promisify(execFile);

/**
 * Runs a host tool (`ps`, `lsof`, `sysctl`, `lease-helper procinfo`) with a total time
 * limit, so a wedged tool cannot keep a lock section open (docs/lease-protocol.md,
 * "Reads inside a lock section"). At the limit the tool is killed and the call rejects.
 */
export function runHostCommand(file: string, args: string[], options: { maxBuffer?: number; timeoutMs?: number } = {}) {
  return execFileAsync(file, args, { maxBuffer: options.maxBuffer, timeout: options.timeoutMs ?? 10_000, killSignal: "SIGKILL" });
}
const run = runHostCommand;
const HELD_CLIENT = join(dirname(fileURLToPath(import.meta.url)), "heldDeviceClient.js");

/** Reads JSON lines from a stream; null means it ended. */
class Lines {
  private queued: string[] = [];
  private waiters: Array<(line: string | null) => void> = [];
  private ended = false;
  constructor(stream: Readable) {
    stream.on("error", () => undefined);
    const lines = createInterface({ input: stream });
    lines.on("line", (line) => { const w = this.waiters.shift(); if (w) w(line); else this.queued.push(line); });
    lines.on("close", () => { this.ended = true; for (const w of this.waiters.splice(0)) w(null); });
  }
  async next(): Promise<Record<string, unknown> | null> {
    const line = this.queued.shift() ?? (this.ended ? null : await new Promise<string | null>((resolve) => this.waiters.push(resolve)));
    return line === null ? null : (JSON.parse(line) as Record<string, unknown>);
  }
}

const collect = (stream: Readable): Promise<string> => new Promise((resolve) => {
  let text = "";
  stream.on("error", () => undefined);
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()));
  stream.on("close", () => resolve(text));
});

/** Collects a stream that may stay open after the output that matters (a process that
 * outlived its parent can keep the pipe): `take` settles at EOF or after `graceMs`, then
 * stops reading. */
const drain = (stream: Readable) => {
  let text = "";
  let ended = false;
  stream.on("error", () => undefined);
  stream.on("data", (chunk: Buffer) => (text += chunk.toString()));
  const closed = new Promise<void>((resolve) => stream.on("close", () => { ended = true; resolve(); }));
  return {
    async take(graceMs: number): Promise<string> {
      if (!ended) await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, graceMs).unref())]);
      stream.destroy();
      return text;
    },
  };
};

/** Helper-enforced limits (docs/lease-protocol.md, "Held commands"). */
const HELD_CLIENT_LIMIT_MS = 45_000;
const SDK_LIMIT_MS = 120_000;

export interface NodeHostOptions {
  helper: string;
  store: LeaseStore;
  endpoint: Endpoint;
  emulatorPath: string;
  avds: () => Promise<AvdInfo[]>;
  lockTimeoutMs?: number;
}

export class NodeHost implements LeaseHost {
  readonly endpoint: Endpoint;
  constructor(private readonly options: NodeHostOptions) {
    this.endpoint = options.endpoint;
  }

  now(): number { return Date.now(); }
  sleep(ms: number): Promise<void> { return new Promise((resolve) => setTimeout(resolve, ms)); }
  randomHex(): string { return randomBytes(4).toString("hex"); }
  thisHost(): string { return hostname(); }
  pathExists(path: string): boolean { return existsSync(path); }
  realPath(path: string): string { try { return realpathSync.native(path); } catch { return path; } }

  async hostBoot(): Promise<string> {
    const { stdout } = await run("/usr/sbin/sysctl", ["-n", "kern.bootsessionuuid"]);
    const value = stdout.trim();
    if (!value) throw new Error("kern.bootsessionuuid is empty");
    return value;
  }

  /** Starts the helper, or fails `LEASE_HELPER_UNAVAILABLE` (not executable, no processes
   * left). Without an `error` listener a failed start would end the whole Node process. */
  private async startHelper(args: string[], options: SpawnOptions) {
    let child: ChildProcess;
    let exited: Promise<number | null>;
    try {
      child = spawn(this.options.helper, args, options);
      // Registered at spawn, so an exit (by code or signal) before anyone waits is not missed.
      exited = new Promise((resolve) => child.once("exit", (code) => resolve(code)));
      await new Promise<void>((resolve, reject) => { child.once("spawn", resolve); child.on("error", reject); });
    } catch (error) {
      fail("LEASE_HELPER_UNAVAILABLE", `The lease helper could not be started: ${(error as Error).message}`);
    }
    return { child, exited };
  }

  async withLock<T>(body: (section: LockSection) => Promise<T>): Promise<T> {
    this.options.store.ensure();
    const fd = openSync(this.options.store.lockFile, "r+");
    try {
      const timeoutMs = this.options.lockTimeoutMs ?? 120_000;
      const { child, exited } = await this.startHelper(["lock", "--fd", "3", "--timeout-ms", String(timeoutMs)], { stdio: ["ignore", "pipe", "ignore", fd] });
      const [code, output] = await Promise.all([exited, collect(child.stdout!)]);
      if (code === 1) {
        let holders: string | undefined;
        try { holders = (await run("/usr/sbin/lsof", ["-n", this.options.store.lockFile])).stdout; } catch { /* best effort */ }
        fail("LEASE_LOCK_TIMEOUT", `The fleet lock was not acquired within ${timeoutMs} ms`, { holders });
      }
      if (code !== 0) fail("LEASE_HELPER_UNAVAILABLE", `lease-helper lock failed: ${output.trim()}`);
      return await body(this.section(fd));
    } finally {
      closeSync(fd);
    }
  }

  private async handoff(command: "launch" | "hold", fd: number, program: string[], stdout: number | "pipe", env?: Record<string, string>, timeoutMs?: number) {
    const limit = timeoutMs === undefined ? [] : ["--timeout-ms", String(timeoutMs)];
    const { child, exited } = await this.startHelper(
      [command, "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", ...limit, "--", ...program],
      { stdio: ["ignore", stdout, stdout, fd, "pipe", "pipe", "pipe"], detached: command === "launch", env: { ...process.env, ...env } });
    const stdio = child.stdio as unknown[];
    const permit = stdio[5] as Writable;
    permit.on("error", () => undefined);
    return {
      child,
      exited,
      report: new Lines(stdio[4] as Readable),
      execError: collect(stdio[6] as Readable),
      stdout: child.stdout ? drain(child.stdout) : { take: async () => "" },
      stderr: child.stderr ? drain(child.stderr) : { take: async () => "" },
      grant: () => permit.end("g"),
      refuse: () => permit.end(),
    };
  }

  private section(fd: number): LockSection {
    const host = this;
    const held = async (program: string[], timeoutMs: number, identified?: (helper: ProcessIdentity, child: ProcessIdentity, pgid: number) => void, env?: Record<string, string>): Promise<HeldResult> => {
      const h = await this.handoff("hold", fd, program, "pipe", env, timeoutMs);
      try {
        const helper = await h.report.next();
        const child = await h.report.next();
        if (!helper?.ok || !child?.ok) fail("LEASE_HELPER_UNAVAILABLE", "lease-helper hold did not report its identity");
        identified?.(
          { pid: helper.pid as number, startSec: helper.startSec as number, startUsec: helper.startUsec as number },
          { pid: child.pid as number, startSec: child.startSec as number, startUsec: child.startUsec as number },
          child.pgid as number,
        );
      } catch (error) {
        // Refuse permission so the helper exits and releases its copy of the fleet lock.
        h.refuse();
        throw error;
      }
      h.grant();
      // Finish at the helper's exit report and exit, not at EOF on the program's stdout: a
      // descendant that left the group, or a child that survived SIGKILL, can keep that
      // pipe open indefinitely. The child exited before the report (or is reported as a
      // survivor), so its output is already in the pipe; read what arrives promptly.
      const [exit] = await Promise.all([h.report.next(), h.exited]);
      const execError = await Promise.race([h.execError, new Promise<string>((resolve) => setTimeout(() => resolve(""), 250).unref())]);
      const [stdout, stderr] = await Promise.all([h.stdout.take(250), h.stderr.take(250)]);
      if (execError.trim()) return { ok: false, stdout: "", exitCode: 127 };
      // The helper's exit report says whether it terminated the command at its time
      // limit; the program's own exit status (which may be any number) does not.
      const groupSurvivors = typeof exit?.groupSurvivors === "number" ? exit.groupSurvivors : 0;
      // Without its exit report the helper may have died while the command still runs.
      if (exit?.ok !== true || exit.role !== "exit") return { ok: false, stdout, exitCode: -1, timedOut: false, groupSurvivors, exitReported: false };
      if (exit?.timedOut === true) return { ok: false, stdout, exitCode: -1, timedOut: true, groupSurvivors };
      const line = stdout.trim().split("\n").pop() ?? "";
      try {
        const parsed = JSON.parse(line) as HeldResult;
        return { ok: parsed.ok === true, stdout: String(parsed.stdout ?? ""), exitCode: Number(parsed.exitCode ?? -1), timedOut: parsed.timedOut === true, groupSurvivors };
      } catch {
        // An SDK tool prints no reply line: its exit status is the result. The device client
        // always prints one, so without it nobody knows what the guest did.
        if (program[1] === HELD_CLIENT) return { ok: false, stdout, exitCode: -1, timedOut: false, groupSurvivors };
        return { ok: h.child.exitCode === 0, stdout, stderr, exitCode: h.child.exitCode ?? -1, timedOut: false, groupSurvivors };
      }
    };
    return {
      heldConsoleKill: (serial) => held([process.execPath, HELD_CLIENT, "kill", serial.replace("emulator-", "")], HELD_CLIENT_LIMIT_MS),
      heldShell: (serial, command) => held([process.execPath, HELD_CLIENT, "shell", String(host.endpoint.port), serial, command], HELD_CLIENT_LIMIT_MS),
      heldSdk: (program, args, identified, env) => held([program, ...args], SDK_LIMIT_MS, identified, env),
      async launch(request: LaunchRequest, progress: LaunchProgress): Promise<LaunchOutcome> {
        const log = openSync(request.log, "a", 0o600);
        try {
          const h = await host.handoff("launch", fd, [request.program, ...request.args], log, request.env);
          try {
            const report = await h.report.next();
            if (!report?.ok) fail("LEASE_HELPER_UNAVAILABLE", `lease-helper launch failed: ${JSON.stringify(report)}`);
            progress.identified({ pid: report.pid as number, pgid: report.pgid as number, startSec: report.startSec as number, startUsec: report.startUsec as number });
            progress.granted();
          } catch (error) {
            // Refuse permission so the helper exits and releases its copy of the fleet lock.
            h.refuse();
            throw error;
          }
          h.grant();
          const execError = (await h.execError).trim();
          h.child.unref();
          if (!execError) return { kind: "possibly-launched" };
          try {
            const parsed = JSON.parse(execError) as { errno?: number };
            return { kind: "exec-failed", errno: parsed.errno ?? -1 };
          } catch {
            return { kind: "exec-failed", errno: -1 };
          }
        } finally {
          closeSync(log);
        }
      },
    };
  }

  avds(): Promise<AvdInfo[]> { return this.options.avds(); }

  async resolveAvd(name: string): Promise<string | null> {
    return findAvd(await this.avds(), name)?.path ?? null;
  }

  adbDevices(): Promise<AdbDevice[]> { return adbDevices(this.endpoint.port); }
  avdName(serial: string): Promise<string> { return consoleAvdName(Number(serial.replace("emulator-", ""))); }
  shell(serial: string, command: string, timeoutMs?: number): Promise<ShellResult> { return adbShell(this.endpoint.port, serial, command, timeoutMs); }

  async ps(): Promise<PsEntry[]> {
    const { stdout } = await run("/bin/ps", ["-axww", "-o", "pid=,pgid=,stat=,args="], { maxBuffer: 16 * 1024 * 1024 });
    return stdout.split("\n").map((line) => /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line))
      .filter((match): match is RegExpExecArray => match !== null && !match[3].startsWith("Z"))
      .map((match) => ({ pid: Number(match[1]), pgid: Number(match[2]), args: match[4] }));
  }

  async listeners(port: number): Promise<number[]> {
    try {
      const { stdout } = await run("/usr/sbin/lsof", ["-nP", `-iTCP@127.0.0.1:${port}`, "-sTCP:LISTEN", "-Fp"]);
      return stdout.split("\n").filter((line) => line.startsWith("p")).map((line) => Number(line.slice(1)));
    } catch (error) {
      // lsof exits 1 when nothing matches.
      if ((error as { code?: number }).code === 1 && !(error as { stderr?: string }).stderr) return [];
      throw error;
    }
  }

  async procinfo(pids: number[]): Promise<Map<number, ProcInfo | "uninspectable" | null>> {
    const result = new Map<number, ProcInfo | "uninspectable" | null>();
    if (pids.length === 0) return result;
    const { stdout } = await run(this.options.helper, ["procinfo", ...pids.map(String)]);
    for (const line of stdout.trim().split("\n")) {
      const info = JSON.parse(line) as Record<string, unknown>;
      const pid = info.pid as number;
      if (info.alive !== true) result.set(pid, null);
      else if (info.inspectable !== true) result.set(pid, "uninspectable");
      else result.set(pid, { pid, startSec: info.startSec as number, startUsec: info.startUsec as number, ppid: info.ppid as number, pgid: info.pgid as number, path: (info.path as string | null) ?? null });
    }
    return result;
  }

  signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): void {
    try { process.kill(-pgid, signal); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
  }

  bindProbe(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      // Node's listen sets SO_REUSEADDR, which ignores TIME_WAIT but fails on a live listener.
      const server = createServer();
      server.once("error", () => resolve(false));
      server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolve(true)));
    });
  }

  binaries(options: string[]): Binaries {
    const launcher = realpathSync.native(requireExecutable(this.options.emulatorPath));
    const qemuDir = join(dirname(launcher), "qemu", "darwin-aarch64");
    const qemu = join(qemuDir, options.includes("-no-window") ? "qemu-system-aarch64-headless" : "qemu-system-aarch64");
    // Stored as a realpath so it compares equal to procinfo's executable path.
    return { launcher, qemu: existsSync(qemu) ? realpathSync.native(qemu) : qemu };
  }

  sha256(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      const hash = createHash("sha256");
      createReadStream(path).on("error", reject).on("data", (chunk) => hash.update(chunk)).on("end", () => resolve(hash.digest("hex")));
    });
  }

  logPath(avd: string, launchId: string): string {
    return join(this.options.store.logs, `${avd}-${launchId}.log`);
  }
}
