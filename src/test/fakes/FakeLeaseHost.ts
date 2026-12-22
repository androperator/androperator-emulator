// A simulated Mac for lease engine tests: AVDs, emulators, processes, ADB, a fake
// clock and an in-memory fleet lock. Behavior knobs let tests script failures.
import { findAvd } from "../../lease/names.js";
import type { AdbDevice, ShellResult } from "../../lease/adbSocket.js";
import type { Endpoint } from "../../lease/endpoint.js";
import type { AvdInfo, Binaries, HeldResult, LaunchOutcome, LaunchProgress, LaunchRequest, LeaseHost, LockSection, ProcInfo, PsEntry } from "../../lease/host.js";
import type { ProcessIdentity } from "../../lease/records.js";
import { fail } from "../../lease/errors.js";

export interface FakeProcess {
  pid: number;
  pgid: number;
  startSec: number;
  startUsec: number;
  args: string;
  path: string;
}

export interface FakeEmulator {
  serial: string;
  avd: string;
  /** Emulator (QEMU) process serving the console. */
  process: FakeProcess;
  bootId: string;
  listed: boolean;
  booted: boolean;
  guestOk: boolean;
  marker: string | null;
  survivesKill: boolean;
  settings: Record<string, string>;
  offline?: boolean;
  consoleDead?: boolean;
}

/** One ADB transport of a physical device (or of an emulator attached over TCP). */
export interface FakePhone {
  serial: string;
  hardware: string;
  model: string;
  bootId: string;
  state: string;
  qemu: string;
  /** Shell commands on this transport fail. */
  hung: boolean;
}

export interface LaunchScript {
  execFails?: boolean;
  /** Clock ms after launch at which ADB lists the emulator; null never. */
  registerAfterMs?: number | null;
  /** Clock ms after launch at which it reports boot completed; null never. */
  bootAfterMs?: number | null;
  survivesKill?: boolean;
  /** The launcher replaces itself with this program (as `exec` does), keeping its PID and start time. */
  execInPlace?: string;
  /** Clock ms after launch at which every process of the launch has exited. */
  exitAfterMs?: number;
}

const QEMU = "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64-headless";
const QEMU_WINDOWED = "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64";

export class FakeLeaseHost implements LeaseHost {
  endpoint: Endpoint = { key: "tcp:127.0.0.1:5037", port: 5037 };
  clock = Date.parse("2026-12-07T00:00:00Z");
  boot = "HOST-BOOT-1";
  avdList: AvdInfo[] = [];
  emulators: FakeEmulator[] = [];
  phones: FakePhone[] = [];
  /** Every command sent to a phone. */
  phoneCommands: string[] = [];
  processes: FakeProcess[] = [];
  /** Programs that register with ADB as `emulator-<port>` but serve no emulator console. */
  simulators: Array<{ serial: string; process: FakeProcess }> = [];
  boundPorts = new Set<number>();
  launches: Array<{ request: LaunchRequest; pid: number }> = [];
  kills: string[] = [];
  signals: Array<{ pgid: number; signal: string }> = [];
  nextLaunch: LaunchScript = {};
  adbFails = false;
  /** The SDK command's lease-helper fails before reporting its identity. */
  sdkHelperFails = false;
  /** Held shell and SDK commands reach their time limit. */
  heldTimesOut = false;
  heldCutOff = false;
  /** `lease-helper procinfo` fails (a plain error, as a failed child process gives). */
  procinfoFails = false;
  /** The launch helper fails before reporting the launcher's identity. */
  launchHelperFails = false;
  /** Group signals are recorded but nothing exits (a process stuck in the kernel). */
  signalsIgnored = false;
  /** The SDK command's hold reports members still in its group after its kills. */
  sdkGroupSurvivors = 0;
  /** The SDK command's helper dies without an exit report. */
  sdkNoExitReport = false;
  /** What a held SDK command does to the AVD set, and the commands run, in order. */
  sdkEffect: ((program: string, args: string[]) => void) | null = null;
  sdkCommands: string[][] = [];
  /** The SDK command exits with this status and error output. */
  sdkExit: { exitCode: number; stderr: string } | null = null;
  /** Environments the last emulator launch and SDK command received. */
  lastLaunchEnv: Record<string, string> | undefined;
  lastSdkEnv: Record<string, string> | undefined;
  /** Guest shell commands fail with this Node system error code (the ADB server went away). */
  shellSystemError: string | null = null;
  /** Times the AVD list was read outside a lock section. */
  avdReadsUnlocked = 0;
  psFails = false;
  lsofFails = false;
  hostBootFails = false;
  /** The guest shell command that writes the lease marker reaches its time limit. */
  markerWriteHangs = false;
  /** Runs before each lock section is taken: what another process does while the lock is free. */
  beforeLock: (() => Promise<void>) | null = null;
  /** After a console kill, the emulator lingers offline with a dead console for this long. */
  killLingerMs = 0;
  existingPaths = new Set<string>();
  /** Symlinks: path to target. */
  links = new Map<string, string>();
  private pid = 1000;
  private hex = 0;
  /** Whether a lock section is running. */
  locked = false;
  private timers: Array<{ at: number; run: () => void }> = [];

  now(): number { return this.clock; }
  async sleep(ms: number): Promise<void> { this.advance(ms); }
  advance(ms: number): void {
    const target = this.clock + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers.splice(this.timers.indexOf(next), 1);
      this.clock = Math.max(this.clock, next.at);
      next.run();
    }
    this.clock = target;
  }
  at(delayMs: number, run: () => void): void { this.timers.push({ at: this.clock + delayMs, run }); }
  randomHex(): string { return (++this.hex).toString(16).padStart(8, "0"); }
  thisHost(): string { return "test-mac"; }
  realPath(path: string): string { return this.links.get(path) ?? path; }
  pathExists(path: string): boolean { return this.existingPaths.has(path); }
  async hostBoot(): Promise<string> {
    if (this.hostBootFails) throw new Error("sysctl timed out");
    return this.boot;
  }

  async withLock<T>(body: (section: LockSection) => Promise<T>): Promise<T> {
    if (this.beforeLock) await this.beforeLock();
    if (this.locked) throw new Error("nested lock section");
    this.locked = true;
    try { return await body(this.section()); } finally { this.locked = false; }
  }
  get isLocked(): boolean { return this.locked; }

  addAvd(name: string, extra: Partial<AvdInfo> = {}): AvdInfo {
    const avd: AvdInfo = { name, path: `/avds/${name}.avd`, api: 35, form: "phone", playStore: false, ...extra };
    this.avdList.push(avd);
    return avd;
  }

  addPhone(hardware: string, extra: Partial<FakePhone> = {}): FakePhone {
    const phone: FakePhone = { serial: hardware, hardware, model: "SM-S901E", bootId: `boot-${hardware}`, state: "device", qemu: "0", hung: false, ...extra };
    this.phones.push(phone);
    return phone;
  }

  spawnProcess(args: string, path: string, pgid?: number): FakeProcess {
    const pid = ++this.pid;
    const process: FakeProcess = { pid, pgid: pgid ?? pid, startSec: Math.floor(this.clock / 1000), startUsec: pid % 1_000_000, args, path };
    this.processes.push(process);
    return process;
  }

  kill(pid: number): void { this.processes = this.processes.filter((p) => p.pid !== pid); }

  /** An emulator started outside the package (no -port in its arguments). */
  runEmulator(avd: string, port: number, options: { listed?: boolean; booted?: boolean; pgid?: number } = {}): FakeEmulator {
    const process = this.spawnProcess(`${QEMU} @${avd}`, QEMU, options.pgid);
    const emulator: FakeEmulator = { serial: `emulator-${port}`, avd, process, bootId: this.newBootId(), listed: options.listed ?? true, booted: options.booted ?? true, guestOk: true, marker: null, survivesKill: false, settings: {} };
    this.emulators.push(emulator);
    return emulator;
  }

  stopEmulator(emulator: FakeEmulator): void {
    this.emulators = this.emulators.filter((e) => e !== emulator);
    this.kill(emulator.process.pid);
    this.processes = this.processes.filter((p) => p.pgid !== emulator.process.pgid || p.pid === emulator.process.pid);
  }

  newBootId(): string { return `${(++this.hex).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`; }

  emulator(serial: string): FakeEmulator | undefined { return this.emulators.find((e) => e.serial === serial); }

  private section(): LockSection {
    return {
      heldConsoleKill: async (serial) => {
        this.kills.push(serial);
        const emulator = this.emulator(serial);
        if (emulator && !emulator.survivesKill) {
          if (this.killLingerMs > 0) {
            emulator.offline = true;
            emulator.consoleDead = true;
            this.at(this.killLingerMs, () => this.stopEmulator(emulator));
          } else this.stopEmulator(emulator);
        }
        return { ok: true, stdout: "", exitCode: 0 };
      },
      heldShell: async (serial, command) => {
        if (this.heldTimesOut) return { ok: false, stdout: "", exitCode: -1, timedOut: true } as HeldResult;
        if (this.heldCutOff) return { ok: false, stdout: "", exitCode: -1, timedOut: false } as HeldResult;
        const result = await this.shell(serial, command);
        return { ok: result.exitCode === 0, stdout: result.stdout, exitCode: result.exitCode };
      },
      heldSdk: async (_program: string, _args: string[], identified: (helper: ProcessIdentity, child: ProcessIdentity, pgid: number) => void, env?: Record<string, string>) => {
        this.lastSdkEnv = env;
        if (this.sdkHelperFails) fail("LEASE_HELPER_UNAVAILABLE", "lease-helper hold did not report its identity");
        identified({ pid: 77, startSec: 1, startUsec: 1 }, { pid: 78, startSec: 1, startUsec: 2 }, 77);
        if (this.heldTimesOut) return { ok: false, stdout: "", exitCode: -1, timedOut: true } as HeldResult;
        if (this.sdkNoExitReport) return { ok: false, stdout: "", exitCode: -1, exitReported: false } as HeldResult;
        this.sdkCommands.push(_args);
        if (this.sdkExit) return { ok: false, stdout: "progress", ...this.sdkExit } as HeldResult;
        this.sdkEffect?.(_program, _args);
        if (this.sdkExit) return { ok: false, stdout: "progress", ...(this.sdkExit as { exitCode: number; stderr: string }) } as HeldResult;
        return { ok: true, stdout: "", exitCode: 0, groupSurvivors: this.sdkGroupSurvivors } as HeldResult;
      },
      launch: async (request: LaunchRequest, progress: LaunchProgress): Promise<LaunchOutcome> => {
        const script = this.nextLaunch;
        this.nextLaunch = {};
        this.lastLaunchEnv = request.env;
        if (this.launchHelperFails) fail("LEASE_HELPER_UNAVAILABLE", "lease-helper launch failed");
        const launcher = this.spawnProcess(`${request.program} ${request.args.join(" ")}`, request.program);
        this.launches.push({ request, pid: launcher.pid });
        progress.identified({ pid: launcher.pid, pgid: launcher.pgid, startSec: launcher.startSec, startUsec: launcher.startUsec });
        progress.granted();
        if (script.execFails) { this.kill(launcher.pid); return { kind: "exec-failed", errno: 2 }; }
        const avd = request.args[request.args.indexOf("-avd") + 1];
        const port = Number(request.args[request.args.indexOf("-port") + 1]);
        const qemuPath = script.execInPlace ?? (request.args.includes("-no-window") ? QEMU : QEMU_WINDOWED);
        if (script.execInPlace) Object.assign(launcher, { path: qemuPath, args: `${qemuPath} ${request.args.join(" ")}` });
        const qemu = script.execInPlace ? launcher : this.spawnProcess(`${qemuPath} -avd ${avd} -port ${port} ${request.args.slice(4).join(" ")}`, qemuPath, launcher.pgid);
        const emulator: FakeEmulator = { serial: `emulator-${port}`, avd, process: qemu, bootId: this.newBootId(), listed: false, booted: false, guestOk: true, marker: null, survivesKill: !!script.survivesKill, settings: {} };
        this.emulators.push(emulator);
        const register = script.registerAfterMs === undefined ? 3_000 : script.registerAfterMs;
        const booted = script.bootAfterMs === undefined ? 9_000 : script.bootAfterMs;
        if (register !== null) this.at(register, () => { emulator.listed = true; });
        if (booted !== null) this.at(booted, () => { emulator.booted = true; });
        if (script.exitAfterMs !== undefined) this.at(script.exitAfterMs, () => {
          this.emulators = this.emulators.filter((e) => e !== emulator);
          this.processes = this.processes.filter((p) => p.pgid !== launcher.pgid);
        });
        return { kind: "possibly-launched" };
      },
    };
  }

  async avds(): Promise<AvdInfo[]> {
    if (!this.locked) this.avdReadsUnlocked++;
    return this.avdList;
  }
  // Like the real host: the emulator resolves an AVD name without regard to case.
  async resolveAvd(name: string): Promise<string | null> { return findAvd(this.avdList, name)?.path ?? null; }

  async adbDevices(): Promise<AdbDevice[]> {
    if (this.adbFails) throw new Error("adb server unavailable");
    return [...this.emulators.filter((e) => e.listed).map((e) => ({ serial: e.serial, state: e.offline ? "offline" : "device" })),
      ...this.simulators.map(({ serial }) => ({ serial, state: "device" })),
      ...this.phones.map(({ serial, state }) => ({ serial, state }))];
  }

  async avdName(serial: string): Promise<string> {
    const emulator = this.emulator(serial);
    if (!emulator?.listed || emulator.consoleDead) throw new Error("read ECONNRESET");
    return emulator.avd;
  }

  async shell(serial: string, command: string): Promise<ShellResult> {
    const phone = this.phones.find((p) => p.serial === serial);
    if (phone) {
      if (this.locked) throw new Error("a phone was contacted while the fleet lock was held");
      this.phoneCommands.push(command);
      if (phone.hung) throw new Error("timed out");
      const values: Record<string, string> = { "ro.serialno": phone.hardware, "ro.product.model": phone.model, "ro.kernel.qemu": phone.qemu, "ro.boot.qemu": "" };
      const stdout = command.split("; ").map((part) => {
        if (part === "cat /proc/sys/kernel/random/boot_id") return phone.bootId;
        const property = /^getprop (\S+)$/.exec(part);
        if (!property || !(property[1] in values)) throw new Error(`unscripted phone command: ${part}`);
        return values[property[1]];
      }).join("\n");
      return { stdout: `${stdout}\n`, stderr: "", exitCode: 0 };
    }
    const emulator = this.emulator(serial);
    if (this.shellSystemError) throw Object.assign(new Error(`connect ${this.shellSystemError}`), { code: this.shellSystemError });
    if (!emulator?.listed || !emulator.guestOk || emulator.offline) throw new Error("device offline");
    const ok = (stdout = ""): ShellResult => ({ stdout, stderr: "", exitCode: 0 });
    if (command === "cat /proc/sys/kernel/random/boot_id") return ok(`${emulator.bootId}\n`);
    if (command === "getprop sys.boot_completed") return ok(emulator.booted ? "1\n" : "\n");
    let match = /^echo (\S+) > \S+ && cat \S+$/.exec(command);
    if (match && this.markerWriteHangs) throw new Error("timed out");
    if (match) { emulator.marker = match[1]; return ok(`${match[1]}\n`); }
    if (command.startsWith("cat /data/local/tmp/androperator-lease")) return ok(emulator.marker ? `${emulator.marker}\n` : "");
    match = /^if \[ "\$\(cat \S+ 2>\/dev\/null\)" = "(\S+)" \]; then rm -f \S+; fi$/.exec(command);
    if (match) { if (emulator.marker === match[1]) emulator.marker = null; return ok(); }
    match = /^settings put (\S+) (\S+) '(.*)'$/.exec(command);
    if (match) { emulator.settings[`${match[1]}/${match[2]}`] = match[3]; return ok(); }
    throw new Error(`unscripted shell command: ${command}`);
  }

  async ps(): Promise<PsEntry[]> {
    if (this.psFails) throw new Error("ps failed");
    return this.processes.map((p) => ({ pid: p.pid, pgid: p.pgid, args: p.args }));
  }

  async listeners(port: number): Promise<number[]> {
    if (this.lsofFails) throw new Error("lsof timed out");
    // An emulator serves its console on an even port and ADB on the next one.
    return [...this.emulators.filter((e) => e.serial === `emulator-${port}` || e.serial === `emulator-${port - 1}`),
      ...this.simulators.filter((s) => s.serial === `emulator-${port - 1}`)].map((e) => e.process.pid);
  }

  async procinfo(pids: number[]): Promise<Map<number, ProcInfo | "uninspectable" | null>> {
    if (this.procinfoFails) throw new Error("lease-helper procinfo exited 2");
    const map = new Map<number, ProcInfo | "uninspectable" | null>();
    for (const pid of pids) {
      const p = this.processes.find((candidate) => candidate.pid === pid);
      map.set(pid, p ? { pid, startSec: p.startSec, startUsec: p.startUsec, ppid: 1, pgid: p.pgid, path: p.path } : null);
    }
    return map;
  }

  signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): void {
    this.signals.push({ pgid, signal });
    if (this.signalsIgnored) return;
    for (const emulator of this.emulators.filter((e) => e.process.pgid === pgid)) this.emulators = this.emulators.filter((e) => e !== emulator);
    this.processes = this.processes.filter((p) => p.pgid !== pgid);
  }

  async bindProbe(port: number): Promise<boolean> {
    return !this.boundPorts.has(port) && !this.emulators.some((e) => {
      const consolePort = Number(e.serial.replace("emulator-", ""));
      return port === consolePort || port === consolePort + 1;
    });
  }

  binaries(options: string[]): Binaries {
    return { launcher: "/sdk/emulator/emulator", qemu: options.includes("-no-window") ? QEMU : QEMU_WINDOWED };
  }

  async sha256(path: string): Promise<string> {
    return path.endsWith("headless") ? "a".repeat(64) : path.endsWith("emulator") ? "b".repeat(64) : "c".repeat(64);
  }

  logPath(avd: string, launchId: string): string { return `/logs/${avd}-${launchId}.log`; }

  identityOf(process: FakeProcess): ProcessIdentity { return { pid: process.pid, startSec: process.startSec, startUsec: process.startUsec }; }
}
