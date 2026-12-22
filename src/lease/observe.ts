// One lock section's view of the host: ADB, ps and process identities, read once
// and refreshed on demand (docs/lease-states.md, "Classifications").
import { nameKey } from "./names.js";
import { fail, isFailure } from "./errors.js";
import type { LeaseHost, PsEntry, ProcInfo } from "./host.js";
import { portOfSerial, sameIdentity, type Launch, type LeaseFileRecord, type ProcessIdentity, type Session } from "./records.js";

export type Running = "running" | "not-running";

export interface Listed {
  serial: string;
  /** ADB's state: `device`, or a transient one such as `offline` while it starts or stops. */
  state: string;
  /** The directory `avd name` resolved to, or null for an AVD this host does not define. */
  path: string | null;
  /** The AVD's name; empty for a device that is no emulator (see `servedByOtherProgram`). */
  name: string;
}

/** Thrown when the host cannot tell (ADB or ps failed, or a device cannot be identified). */
export function cannotTell(message: string, details?: Record<string, unknown>): never {
  fail("ADB_QUERY_FAILED", message, details);
}

export class Observation {
  private listed: Listed[] | null = null;
  private table: PsEntry[] | null = null;
  private infos = new Map<number, ProcInfo | "uninspectable" | null>();
  private boot: string | null = null;

  constructor(readonly host: LeaseHost, private readonly aliases: (path: string) => string[]) {}

  /** Forget everything read so far (barrier rechecks, after waits). */
  refresh(): void {
    this.listed = null;
    this.table = null;
    this.infos.clear();
  }

  async hostBoot(): Promise<string> {
    if (this.boot === null) {
      try {
        this.boot = await this.host.hostBoot();
      } catch (error) {
        if (isFailure(error)) throw error;
        cannotTell(`Could not read the host boot: ${(error as Error).message}`);
      }
    }
    return this.boot;
  }

  /** Every emulator ADB lists in the `device` state, identified. */
  async adb(): Promise<Listed[]> {
    if (this.listed) return this.listed;
    let devices;
    try {
      devices = await this.host.adbDevices();
    } catch (error) {
      cannotTell(`adb devices failed: ${(error as Error).message}`);
    }
    const listed: Listed[] = [];
    for (const device of devices) {
      if (!device.serial.startsWith("emulator-")) continue;
      // An offline emulator is still identified through its console.
      let name: string;
      try {
        name = await this.host.avdName(device.serial);
      } catch (error) {
        if (await this.servedByOtherProgram(device.serial)) {
          listed.push({ serial: device.serial, state: device.state, name: "", path: null });
          continue;
        }
        cannotTell(`Could not identify the AVD running as ${device.serial}: ${(error as Error).message}`, { serial: device.serial });
      }
      listed.push({ serial: device.serial, state: device.state, name, path: await this.host.resolveAvd(name) });
    }
    this.listed = listed;
    return listed;
  }

  /**
   * Is a serial without a working console served by a program that is no emulator (one
   * that only registers with ADB under such a name, as DroidSim does)? Only when the one
   * process listening on its ADB port is known and is neither QEMU nor running an AVD:
   * an emulator whose console hangs still has its own process there.
   */
  private async servedByOtherProgram(serial: string): Promise<boolean> {
    const port = portOfSerial(serial);
    if (port === null) return false;
    let pids: number[];
    try {
      pids = [...new Set(await this.host.listeners(port + 1))];
    } catch {
      return false; // the caller reports that it cannot identify the device
    }
    if (pids.length !== 1) return false;
    const process = (await this.ps()).find((entry) => entry.pid === pids[0]);
    return process !== undefined && !/qemu-system/.test(process.args) && Observation.avdArgs(process.args).length === 0;
  }

  async ps(): Promise<PsEntry[]> {
    if (this.table) return this.table;
    try {
      this.table = await this.host.ps();
    } catch (error) {
      cannotTell(`ps failed: ${(error as Error).message}`);
    }
    return this.table;
  }

  async info(pid: number): Promise<ProcInfo | "uninspectable" | null> {
    if (!this.infos.has(pid)) {
      let result;
      try {
        result = await this.host.procinfo([pid]);
      } catch (error) {
        if (isFailure(error)) throw error;
        return cannotTell(`lease-helper procinfo failed: ${(error as Error).message}`, { pid });
      }
      this.infos.set(pid, result.get(pid) ?? null);
    }
    return this.infos.get(pid)!;
  }

  async matches(identity: ProcessIdentity): Promise<boolean> {
    const info = await this.info(identity.pid);
    return info !== null && info !== "uninspectable" && sameIdentity(info, identity);
  }

  async groupMembers(pgid: number): Promise<number[]> {
    return (await this.ps()).filter((entry) => entry.pgid === pgid).map((entry) => entry.pid);
  }

  /** Names a ps entry runs as an emulator AVD (`-avd N` or `@N`). */
  static avdArgs(args: string): string[] {
    const words = args.split(/\s+/);
    const names: string[] = [];
    words.forEach((word, index) => {
      if (word === "-avd" && words[index + 1]) names.push(words[index + 1]);
      else if (word.startsWith("@") && word.length > 1) names.push(word.slice(1));
    });
    return names;
  }

  /** Names that count for a directory: its aliases plus the filed names of its records. */
  namesFor(path: string, records: LeaseFileRecord[]): Set<string> {
    return new Set([...this.aliases(path), ...records.filter((r) => r.path === path).map((r) => r.avd)].map(nameKey));
  }

  /**
   * Emulators ADB lists for this directory, identified through their console. An
   * `offline` emulator (adbd hung or not up) still counts: guest reads on it fail as
   * "cannot tell", but process matches and console commands still work.
   */
  async listedFor(path: string): Promise<Listed[]> {
    return (await this.adb()).filter((entry) => entry.path === path);
  }

  async isRunning(path: string, records: LeaseFileRecord[]): Promise<boolean> {
    if ((await this.adb()).some((entry) => entry.path === path)) return true;
    const names = this.namesFor(path, records);
    return (await this.ps()).some((entry) => Observation.avdArgs(entry.args).some((name) => names.has(nameKey(name))));
  }

  /**
   * The emulator process serving `serial` for `path`: the process listening on the
   * console port, whose arguments name the AVD. Throws "cannot tell" otherwise.
   */
  async emulatorProcess(serial: string, path: string, records: LeaseFileRecord[]): Promise<PsEntry & { identity: ProcessIdentity }> {
    const port = portOfSerial(serial)!;
    let pids: number[];
    try {
      pids = [...new Set(await this.host.listeners(port))];
    } catch (error) {
      cannotTell(`lsof failed: ${(error as Error).message}`, { serial });
    }
    const names = this.namesFor(path, records);
    const table = await this.ps();
    const candidates = pids.map((pid) => table.find((entry) => entry.pid === pid))
      .filter((entry): entry is PsEntry => entry !== undefined && Observation.avdArgs(entry.args).some((name) => names.has(nameKey(name))));
    if (pids.length !== 1 || candidates.length !== 1) {
      cannotTell(`Cannot tell which process serves ${serial}`, { serial, listeners: pids });
    }
    const info = await this.info(candidates[0].pid);
    if (info === null || info === "uninspectable") cannotTell(`Cannot inspect the process serving ${serial}`, { serial, pid: candidates[0].pid });
    return { ...candidates[0], identity: { pid: info.pid, startSec: info.startSec, startUsec: info.startUsec } };
  }

  /** A guest shell command; a transport failure (device offline, server gone) is "cannot tell". */
  async shell(serial: string, command: string): Promise<{ stdout: string; exitCode: number }> {
    try {
      return await this.host.shell(serial, command);
    } catch (error) {
      if (isFailure(error)) throw error;
      return cannotTell(`Could not run a shell command on ${serial}: ${(error as Error).message}`, { serial });
    }
  }

  async bootId(serial: string): Promise<string> {
    let result;
    try {
      result = await this.host.shell(serial, "cat /proc/sys/kernel/random/boot_id");
    } catch (error) {
      cannotTell(`Could not read the boot ID of ${serial}: ${(error as Error).message}`, { serial });
    }
    const bootId = result.stdout.trim();
    if (result.exitCode !== 0 || !/^[0-9a-f-]{36}$/.test(bootId)) cannotTell(`Could not read the boot ID of ${serial}`, { serial });
    return bootId;
  }

  /** The session the serial runs now, for this directory. */
  async session(serial: string, path: string, records: LeaseFileRecord[]): Promise<Session> {
    if (!(await this.listedFor(path)).some((entry) => entry.serial === serial)) {
      cannotTell(`${serial} does not run this AVD`, { serial });
    }
    const process = await this.emulatorProcess(serial, path, records);
    const bootId = await this.bootId(serial);
    return { bootId, process: process.identity };
  }

  /** Is the device on `serial` in `session` right now? "Cannot tell" throws. */
  async inSession(serial: string, path: string, session: Session, records: LeaseFileRecord[]): Promise<boolean> {
    if (session.bootId === null) return false;
    if (!(await this.listedFor(path)).some((entry) => entry.serial === serial)) return false;
    const process = await this.emulatorProcess(serial, path, records);
    if (!sameIdentity(process.identity, session.process)) return false;
    return (await this.bootId(serial)) === session.bootId;
  }

  async launchCurrent(launch: Launch): Promise<boolean> {
    return launch.hostBoot === (await this.hostBoot());
  }

  /** Own launch alive: the recorded launcher still runs, or its process group has a member. */
  async ownLaunchAlive(launch: Launch | null): Promise<boolean> {
    if (launch === null || launch.phase === "intent" || launch.pid === null) return false;
    if (!(await this.launchCurrent(launch))) return false;
    if (await this.matches({ pid: launch.pid, startSec: launch.startSec!, startUsec: launch.startUsec! })) return true;
    return (await this.groupMembers(launch.pgid!)).length > 0;
  }

  /**
   * Does this process belong to the launch? The launcher itself does, whatever it runs now:
   * `exec` keeps its PID and start time. So does a member of its group, unless the group's
   * leader is another process: a PID is reused only once the old group is empty.
   */
  async ofLaunch(launch: ProcessIdentity & { pgid: number }, process: PsEntry & { identity: ProcessIdentity }): Promise<"launcher" | "member" | null> {
    if (sameIdentity(process.identity, launch)) return "launcher";
    if (process.pgid !== launch.pgid) return null;
    return (await this.info(launch.pid)) === null || (await this.matches(launch)) ? "member" : null;
  }

  /** Own launch registered: alive, ADB lists the serial for this directory, its emulator process is the launch's. "Cannot tell" throws. */
  async ownLaunchRegistered(record: LeaseFileRecord & { serial: string; launch: Launch | null }, records: LeaseFileRecord[]): Promise<boolean> {
    const launch = record.launch;
    if (!(await this.ownLaunchAlive(launch))) return false;
    if (!(await this.listedFor(record.path)).some((entry) => entry.serial === record.serial)) return false;
    const process = await this.emulatorProcess(record.serial, record.path, records);
    const relation = await this.ofLaunch(launch as ProcessIdentity & { pgid: number }, process);
    if (relation !== "member") return relation === "launcher";
    const info = await this.info(process.pid);
    return info !== null && info !== "uninspectable" && info.path === launch!.qemu.path;
  }
}
