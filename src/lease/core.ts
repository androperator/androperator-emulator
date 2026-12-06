// Shared lease steps: device state, the gone barrier, reconcile, stop (S), finish
// stopping (F) and port allocation (docs/lease-states.md).
import { fail, isFailure } from "./errors.js";
import type { LeaseHost, LockSection } from "./host.js";
import { Observation } from "./observe.js";
import { portOfSerial, type Launch, type LeaseFileRecord, type ProcessIdentity, type Session } from "./records.js";
import type { LeaseStore, StoredRecord, Fleet } from "./store.js";
import type { ContainmentAllowlist } from "./containment.js";

export type DeviceState = "ours" | "own-registered" | "own-unregistered" | "foreign" | "absent";
export type Placed = Extract<LeaseFileRecord, { serial: string }>;

export const MARKER = "/data/local/tmp/androperator-lease";
export const BARRIER_MS = 30_000;
export const STUCK_STOPPING_MS = 5 * 60_000;

export const iso = (ms: number) => new Date(ms).toISOString();

export class Section {
  fleet: Fleet;
  readonly see: Observation;

  constructor(
    readonly host: LeaseHost,
    readonly store: LeaseStore,
    readonly lock: LockSection,
    readonly aliasesOf: (path: string) => string[],
    readonly containment: ContainmentAllowlist,
  ) {
    this.fleet = store.read();
    this.see = new Observation(host, aliasesOf);
  }

  get records(): LeaseFileRecord[] {
    return this.fleet.records.map((stored) => stored.record);
  }

  reread(): void {
    this.fleet = this.store.read();
  }

  /** Records of a directory: by path, plus any record (corrupt included) filed under one of its names. */
  of(path: string): { records: StoredRecord[]; corrupt: Fleet["corrupt"] } {
    const names = new Set(this.aliasesOf(path));
    return {
      records: this.fleet.records.filter((stored) => stored.record.path === path || names.has(stored.name)),
      corrupt: this.fleet.corrupt.filter((corrupt) => names.has(corrupt.name)),
    };
  }

  find(id: string): StoredRecord | undefined {
    return this.fleet.records.find((stored) => stored.record.id === id);
  }

  write(record: LeaseFileRecord): void {
    record.updatedAt = iso(this.host.now());
    this.store.write(record);
    this.reread();
  }

  remove(stored: StoredRecord): void {
    this.store.remove(stored.file);
    this.reread();
  }

  /** Writes `successor`, then removes `replaced` when it was filed under another name. */
  replace(replaced: StoredRecord | undefined, successor: LeaseFileRecord): void {
    this.write(successor);
    if (replaced && replaced.name !== successor.avd) {
      const current = this.fleet.records.find((stored) => stored.file === replaced.file);
      if (current) this.remove(current);
    }
  }

  // --- classification -------------------------------------------------------

  async deviceState(record: Placed): Promise<DeviceState> {
    const records = this.records;
    const launch = "launch" in record ? (record.launch as Launch | null) : null;
    // Fleet-wide reads fail as "cannot tell" (ADB_QUERY_FAILED), not as an unconfirmed boot.
    await this.see.adb();
    await this.see.ps();
    const placedFirst = { ...record, launch } as Placed & { launch: Launch | null };
    if (launch && !launch.registered && (await this.see.ownLaunchRegistered(placedFirst, records))) await this.noteRegistered(record);
    if (record.session) {
      try {
        if (await this.see.inSession(record.serial, record.path, record.session, records)) return "ours";
      } catch (error) {
        if (record.state !== "stopping") {
          if (isFailure(error)) fail("LEASE_BOOT_UNCONFIRMED", error.message, error.details);
          throw error;
        }
      }
    }
    const placed = { ...record, launch } as Placed & { launch: Launch | null };
    const registeredNow = await this.see.ownLaunchRegistered(placed, records);
    if (registeredNow && launch && !launch.registered) await this.noteRegistered(record);
    if ((record.session === null || record.state === "stopping") && registeredNow) return "own-registered";
    if (!registeredNow && (await this.see.ownLaunchAlive(launch))) {
      if (launch!.registered) fail("ADB_QUERY_FAILED", `The emulator for ${record.avd} is registered but not listed right now; retry`, { serial: record.serial });
      return "own-unregistered";
    }
    return (await this.see.isRunning(record.path, records)) ? "foreign" : "absent";
  }

  /** Sets launch.registered when the serial's emulator process runs the launch's QEMU binary. */
  async noteRegistered(record: Placed): Promise<void> {
    const launch = (record as { launch?: Launch | null }).launch;
    if (!launch || launch.registered) return;
    const process = await this.see.emulatorProcess(record.serial, record.path, this.records);
    const info = await this.see.info(process.pid);
    if (info === null || info === "uninspectable" || info.path !== launch.qemu.path) return;
    const stored = this.find(record.id);
    if (!stored) return;
    const next = structuredClone(stored.record) as Placed & { launch: Launch };
    next.launch.registered = true;
    this.write(next);
    launch.registered = true;
  }

  // --- the gone barrier -----------------------------------------------------

  async goneOnce(record: LeaseFileRecord, waivers: { containment?: boolean; leaderGone?: boolean } = {}): Promise<boolean> {
    this.see.refresh();
    if (await this.see.isRunning(record.path, this.records)) return false;
    const launch = "launch" in record ? (record.launch as Launch | null) : null;
    if (launch === null || launch.phase === "intent" || launch.phase === "exec-failed") return true;
    if (!(await this.see.launchCurrent(launch))) return true;
    if (await this.see.ownLaunchAlive(launch)) {
      const leaderAlive = await this.see.matches({ pid: launch.pid!, startSec: launch.startSec!, startUsec: launch.startUsec! });
      if (!(waivers.leaderGone && !leaderAlive)) return false;
    }
    if ((launch.phase === "granted" || launch.phase === "possibly-launched") && !launch.registered && !waivers.containment) {
      return this.containment.covers(launch, (path) => this.host.sha256(path));
    }
    return true;
  }

  async gone(record: LeaseFileRecord, boundMs = BARRIER_MS, waivers: { containment?: boolean; leaderGone?: boolean } = {}): Promise<boolean> {
    const end = this.host.now() + boundMs;
    for (;;) {
      // "Cannot tell" while an emulator shuts down (its console closing) is not gone yet.
      try {
        if (await this.goneOnce(record, waivers)) return true;
      } catch (error) {
        if (!isFailure(error, "ADB_QUERY_FAILED")) throw error;
      }
      if (this.host.now() >= end) return false;
      await this.host.sleep(1_000);
    }
  }

  // --- S and F --------------------------------------------------------------

  /** Mark `stopping` (keeping fields); an idle record becomes ordinary/stopping. */
  markStopping(given: StoredRecord): StoredRecord {
    // Always act on the current file: earlier steps of this section may have updated it.
    const stored = this.find(given.record.id) ?? given;
    const record = stored.record as Placed;
    const now = iso(this.host.now());
    let next: LeaseFileRecord;
    if (record.kind === "idle") {
      const { releasedBy: _released, ...rest } = record;
      void _released;
      next = { ...rest, kind: "ordinary", state: "stopping", id: `res-${this.host.randomHex()}`, launch: null, stoppingSince: now } as LeaseFileRecord;
    } else if (record.state === "stopping") {
      return stored;
    } else if (record.kind === "lease") {
      const { expected: _expected, ...rest } = record as Placed & { expected?: unknown };
      void _expected;
      next = { ...rest, state: "stopping", stoppingSince: now } as LeaseFileRecord;
    } else {
      const ordinary = record as Extract<LeaseFileRecord, { kind: "ordinary" }>;
      next = { ...ordinary, state: "stopping", stoppingSince: now } as LeaseFileRecord;
      if (ordinary.launch === null) delete (next as { deadline?: string }).deadline;
    }
    this.write(next);
    return this.fleet.records.find((s) => s.record.id === next.id)!;
  }

  async clearMarker(serial: string, leaseId: string): Promise<void> {
    const result = await this.host.shell(serial, `if [ "$(cat ${MARKER} 2>/dev/null)" = "${leaseId}" ]; then rm -f ${MARKER}; fi`);
    if (result.exitCode !== 0) fail("ADB_QUERY_FAILED", `Could not clear the lease marker on ${serial}`, { serial });
  }

  async kill(serial: string): Promise<void> {
    const result = await this.lock.heldConsoleKill(serial);
    if (!result.ok) {
      // The console may close before replying once the emulator is going down; the
      // gone barrier decides.
    }
  }

  /** S: the record's device state is ours or own-registered. Returns whether the barrier passed. */
  async stop(stored: StoredRecord, state: DeviceState): Promise<boolean> {
    const marked = this.markStopping(stored);
    const record = marked.record as Placed;
    if (record.kind === "lease" && state === "ours") await this.clearMarker(record.serial, record.id);
    await this.kill(record.serial);
    return this.gone(record);
  }

  /** F: finish a stopping record. Returns whether the barrier passed. */
  async finishStopping(stored: StoredRecord): Promise<boolean> {
    const record = stored.record as Placed;
    const launch = "launch" in record ? (record.launch as Launch | null) : null;
    let kill = false;
    if (launch) {
      try {
        const state = await this.deviceState(record);
        kill = state === "ours" || state === "own-registered";
      } catch (error) {
        // Registered but not listed right now: no kill; the barrier decides.
        if (!isFailure(error, "ADB_QUERY_FAILED")) throw error;
        kill = false;
      }
    } else {
      kill = await this.processMatches(record);
    }
    if (kill) await this.kill(record.serial);
    return this.gone(record);
  }

  /** A record without a launch whose serial's emulator process is its session's process. No guest read. */
  async processMatches(record: Placed): Promise<boolean> {
    if (!record.session) return false;
    if (!(await this.see.listedFor(record.path)).some((entry) => entry.serial === record.serial)) return false;
    try {
      const process = await this.see.emulatorProcess(record.serial, record.path, this.records);
      return process.identity.pid === record.session.process.pid && process.identity.startSec === record.session.process.startSec
        && process.identity.startUsec === record.session.process.startUsec;
    } catch {
      return false;
    }
  }

  // --- reconcile ------------------------------------------------------------

  staleReason(record: LeaseFileRecord): string | null {
    if (record.kind !== "lease") return null;
    const now = this.host.now();
    if (record.state === "failed") return "failed";
    if (record.state === "stopping") return now - Date.parse(record.stoppingSince) > STUCK_STOPPING_MS ? "stuck stopping" : null;
    if (Date.parse(record.expiresAt) <= now) return "expired";
    if (record.owner.host === this.host.thisHost() && record.owner.worktree && !this.host.pathExists(record.owner.worktree)) return "owner worktree deleted";
    return null;
  }

  async reconcile(path: string, sdkFilesConsistent: (record: Extract<LeaseFileRecord, { kind: "sdk" }>) => Promise<boolean>): Promise<void> {
    // R0: complete interrupted replacements first.
    for (const stored of [...this.of(path).records]) {
      const record = stored.record;
      const replaceable = record.kind === "idle" || (record.kind === "lease" && record.state !== "stopping" && this.staleReason(record) !== null);
      const named = this.of(path).records.some((other) => other !== stored && "replaces" in other.record && other.record.replaces === record.id);
      if (replaceable && named) this.remove(stored);
    }
    for (const stored of [...this.of(path).records]) {
      const record = stored.record;
      if (record.kind === "ordinary" && (record.state === "booting" || record.state === "failed")) {
        if (await this.see.ownLaunchRegistered(record, this.records) || await this.goneOnce(record)) this.remove(stored);
      } else if (record.kind === "ordinary" && record.state === "stopping") {
        if (await this.finishStopping(stored)) this.remove(stored);
      } else if (record.kind === "sdk") {
        if (await this.sdkWriterGone(record) && await sdkFilesConsistent(record)) this.remove(stored);
      } else if (record.kind === "idle") {
        if (!(await this.see.isRunning(record.path, this.records))) this.remove(stored);
      }
    }
  }

  async sdkWriterGone(record: Extract<LeaseFileRecord, { kind: "sdk" }>): Promise<boolean> {
    this.see.refresh();
    if (record.hostBoot !== (await this.see.hostBoot())) return true;
    if ((await this.see.groupMembers(record.pgid)).length > 0) return false;
    if (await this.see.matches(record.helper)) return false;
    return !(record.child && (await this.see.matches(record.child)));
  }

  // --- ports ----------------------------------------------------------------

  async portAvailable(port: number, exclude: Set<string>): Promise<boolean> {
    if (port % 2 !== 0 || port < 5554 || port > 5584) return false;
    for (const record of this.records) {
      if (exclude.has(record.id) || !("serial" in record)) continue;
      if (record.port === port || portOfSerial(record.serial) === port) return false;
    }
    if ((await this.see.adb()).some((entry) => portOfSerial(entry.serial) === port)) return false;
    return (await this.host.bindProbe(port)) && (await this.host.bindProbe(port + 1));
  }

  async allocatePort(requested: number | null, exclude: Set<string>): Promise<number> {
    if (requested !== null) {
      if (await this.portAvailable(requested, exclude)) return requested;
      fail("LEASE_PORT_BUSY", `Port ${requested} is not free`, { port: requested, retryable: true });
    }
    for (let port = 5554; port <= 5584; port += 2) if (await this.portAvailable(port, exclude)) return port;
    fail("LEASE_PORT_BUSY", "No emulator console port is free", { retryable: true });
  }

  // --- launch identity helpers ----------------------------------------------

  async readSession(serial: string, path: string): Promise<Session> {
    return this.see.session(serial, path, this.records);
  }

  async identityMatches(identity: ProcessIdentity): Promise<boolean> {
    this.see.refresh();
    return this.see.matches(identity);
  }
}
