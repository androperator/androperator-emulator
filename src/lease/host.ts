// Everything the lease engine observes or does outside its own records goes through
// this interface. The real implementation is nodeHost.ts; tests use a simulated host.
import type { Endpoint } from "./endpoint.js";
import type { ProcessIdentity } from "./records.js";
import type { AdbDevice, ShellResult } from "./adbSocket.js";

export interface AvdInfo {
  name: string;
  /** Realpath of the AVD content directory; aliases share it. */
  path: string;
  api: number | null;
  form: "phone" | "fold" | "tablet" | "wear" | "tv" | "auto";
  playStore: boolean;
}

export interface PsEntry {
  pid: number;
  pgid: number;
  args: string;
}

export interface ProcInfo extends ProcessIdentity {
  ppid: number;
  pgid: number;
  path: string | null;
}

export interface LaunchRequest {
  program: string;
  args: string[];
  env: Record<string, string>;
  log: string;
}

/** Callbacks a launch makes, all inside the caller's lock section. */
export interface LaunchProgress {
  /** The helper reported its identity; persist it before permission is granted. */
  identified(identity: ProcessIdentity & { pgid: number }): void;
  /** Persist `granted` (written and synced) before the permission byte is sent. */
  granted(): void;
}

export type LaunchOutcome =
  | { kind: "launched" }
  | { kind: "exec-failed"; errno: number }
  | { kind: "possibly-launched" };

export interface HeldResult {
  ok: boolean;
  stdout: string;
  exitCode: number;
  /** Error output of an SDK command. */
  stderr?: string;
  /** The command reached its time limit (the client's own, or the helper's). */
  timedOut?: boolean;
  /** Members still alive in the command's group after the helper's kills (normally 0). */
  groupSurvivors?: number;
  /** False when the helper exited without its exit report (killed, or a wait failed). */
  exitReported?: boolean;
}

export interface Binaries {
  launcher: string;
  /** The QEMU binary the launcher selects for these options. */
  qemu: string;
}

export interface LockSection {
  /** Runs a device command as a held command, keeping the lock until it exits. */
  heldConsoleKill(serial: string): Promise<HeldResult>;
  heldShell(serial: string, command: string): Promise<HeldResult>;
  /** Runs `lease-helper launch` with this section's lock descriptor. */
  launch(request: LaunchRequest, progress: LaunchProgress): Promise<LaunchOutcome>;
  /** Runs an SDK command as a held command; `identified` persists helper identity first. */
  heldSdk(program: string, args: string[], identified: (helper: ProcessIdentity, child: ProcessIdentity, pgid: number) => void, env?: Record<string, string>): Promise<HeldResult>;
}

export interface LeaseHost {
  readonly endpoint: Endpoint;
  now(): number;
  sleep(ms: number): Promise<void>;
  hostBoot(): Promise<string>;
  /** Takes the fleet lock, runs `body`, releases it (also on throw). */
  withLock<T>(body: (section: LockSection) => Promise<T>): Promise<T>;

  avds(): Promise<AvdInfo[]>;
  /** Realpath of the directory a name resolves to, or null if the name is not an AVD. */
  resolveAvd(name: string): Promise<string | null>;
  thisHost(): string;
  pathExists(path: string): boolean;
  /** The path with symlinks resolved and its on-disk letter case; as given if nothing is there. */
  realPath(path: string): string;

  /** Throws on ADB failure; never returns an empty list for a failed query. */
  adbDevices(): Promise<AdbDevice[]>;
  avdName(serial: string): Promise<string>;
  shell(serial: string, command: string, timeoutMs?: number): Promise<ShellResult>;

  /** Throws on failure. */
  ps(): Promise<PsEntry[]>;
  /** PIDs listening on TCP 127.0.0.1:port (the emulator console). Throws on failure. */
  listeners(port: number): Promise<number[]>;
  procinfo(pids: number[]): Promise<Map<number, ProcInfo | "uninspectable" | null>>;
  signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): void;

  bindProbe(port: number): Promise<boolean>;
  binaries(options: string[]): Binaries;
  sha256(path: string): Promise<string>;
  /** Launch log path for a new launch. */
  logPath(avd: string, launchId: string): string;
  randomHex(): string;
}
