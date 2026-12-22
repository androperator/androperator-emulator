// The lease operations (docs/lease-states.md, "Operations").
import { findAvd, nameKey, sameName } from "./names.js";
import { fail, isFailure, type LeaseFailure } from "./errors.js";
import type { AvdInfo, LaunchOutcome, LeaseHost } from "./host.js";
import { Section, MARKER, iso, noKill, type DeviceState, type Placed } from "./core.js";
import { Observation } from "./observe.js";
import type { ContainmentAllowlist } from "./containment.js";
import { sameSession, withState, type Launch, type LeaseFileRecord, type LeaseRecord, type Owner, type Session, type ProcessIdentity, sameIdentity } from "./records.js";
import { PhoneLeases } from "./phones.js";
import type { LeaseStore, StoredRecord } from "./store.js";

export const LEASE_START_OPTIONS = ["-no-snapshot"];
export const ORDINARY_MODE_OPTIONS = {
  cold: ["-no-snapshot-load", "-no-boot-anim"],
  quick: ["-no-boot-anim"],
  wipe: ["-wipe-data", "-no-boot-anim"],
} as const;
export const CALLER_OPTIONS_WITH_VALUE = new Set(["-gpu", "-memory", "-cores", "-camera-back", "-camera-front", "-netdelay", "-netspeed", "-feature"]);
export const CALLER_OPTIONS_FLAG = new Set(["-no-window", "-no-audio", "-no-boot-anim", "-verbose"]);

export function validateCallerOptions(options: string[]): void {
  for (let i = 0; i < options.length; i++) {
    const option = options[i];
    if (CALLER_OPTIONS_FLAG.has(option)) continue;
    if (CALLER_OPTIONS_WITH_VALUE.has(option) && i + 1 < options.length && !options[i + 1].startsWith("-")) { i++; continue; }
    fail("LEASE_OPTION_REFUSED", `Emulator option ${option} is not allowed for managed starts`, { option });
  }
}

export function managedOptions(base: readonly string[], headless: { window: boolean; audio: boolean }, caller: string[] = []): string[] {
  validateCallerOptions(caller);
  return [...base, "-crash-report-mode", "disabled",
    ...(headless.window ? [] : ["-no-window"]), ...(headless.audio ? [] : ["-no-audio"]), ...caller];
}

/** Settings a guarded write accepts; checked at run time on every platform. */
export function validateDeviceSetting(setting: { namespace: string; key: string; value: string }): void {
  if (!["system", "secure", "global"].includes(setting.namespace)) fail("INVALID_ARGUMENT", "The settings namespace must be system, secure or global", { namespace: setting.namespace });
  if (!/^[A-Za-z0-9_.]+$/.test(setting.key) || !/^[A-Za-z0-9_.:,/ -]*$/.test(setting.value)) fail("INVALID_ARGUMENT", "Unsupported setting key or value");
}

export interface AcquireRequest {
  purpose: string;
  avd?: string;
  api?: number;
  form?: AvdInfo["form"];
  playStore?: boolean;
  port?: number;
  ttlSeconds?: number;
  waitSeconds?: number;
  bootTimeoutSeconds?: number;
  window?: boolean;
  audio?: boolean;
  takeRunning?: boolean;
  reclaim?: boolean;
  owner?: Partial<Owner>;
  options?: string[];
}

export interface AcquireResult {
  lease: string;
  avd: string;
  serial: string;
  endpoint: string;
  expiresAt: string;
  expiresInSeconds: number;
  adopted: boolean;
  reclaimed: string | null;
  launch: { id: string; pid: number | null; log: string } | null;
}

type Classification =
  | { kind: "blocked" | "held" | "reserved" | "skipped"; failure: LeaseFailure }
  | { kind: "handoff"; idle: StoredRecord }
  | { kind: "adopt"; serial: string; replaced?: StoredRecord }
  | { kind: "boot"; replaced?: StoredRecord };

const failure = (code: LeaseFailure["code"], message: string, details?: Record<string, unknown>): LeaseFailure =>
  details ? { code, message, details } : { code, message };

export interface EngineDeps {
  host: LeaseHost;
  store: LeaseStore;
  containment: ContainmentAllowlist;
  sdkFilesConsistent?: (record: Pick<Extract<LeaseFileRecord, { kind: "sdk" }>, "operation" | "name" | "path">) => Promise<boolean>;
  /** Where `create` places a new AVD's directory (`<avdHome>/<name>.avd`). */
  avdHome: string;
}

export interface RecoverEntry {
  kind: string;
  id: string;
  file: string;
  action: "stopped" | "discarded" | "removed" | "skipped" | "kept";
  code: string | null;
  /** The record's state when recover reached it; null for a corrupt record. */
  state: string | null;
  signaled: string[];
  inconsistent: string | null;
  groupMembers: number[];
}

export class LeaseEngine {
  /** Leases and holds on phones. Emulator operations never read their records. */
  readonly phones: PhoneLeases;

  constructor(private readonly deps: EngineDeps) {
    this.phones = new PhoneLeases(deps.host, deps.store);
  }

  private get host(): LeaseHost { return this.deps.host; }

  /** One lock section. `exempt` operations run during maintenance. */
  async section<T>(body: (s: Section, avds: AvdInfo[]) => Promise<T>, options: { exempt?: boolean } = {}): Promise<T> {
    return this.host.withLock(async (lock) => {
      // The AVD list justifies the section's decisions, so it is read under the lock.
      const avds = await this.host.avds();
      const aliases = (path: string) => avds.filter((avd) => avd.path === path).map((avd) => avd.name);
      const s = new Section(this.host, this.deps.store, lock, aliases, this.deps.containment);
      if (!options.exempt && this.deps.store.maintenance()) fail("LEASE_MAINTENANCE", "Lease maintenance is on");
      return body(s, avds);
    });
  }

  private reconcile(s: Section, path: string): Promise<void> {
    return s.reconcile(path, this.deps.sdkFilesConsistent ?? (async () => true));
  }

  /** Who holds a lease, for LEASE_HELD. Kept under `holder`: a top-level `lease` in an
   *  error is the caller's own, and the ID is what authorizes acting on a lease. */
  private holder(s: Section, record: LeaseRecord) {
    return { lease: record.id, owner: record.owner, purpose: record.purpose, ...this.expiry(record), staleReason: s.staleReason(record) };
  }

  private conflictCheck(s: Section, path: string): void {
    const { records, corrupt } = s.of(path);
    if (records.length + corrupt.length > 1) {
      fail("LEASE_CONFLICTING_RECORDS", "More than one record exists for this AVD's directory", { avd: records[0]?.record.avd ?? corrupt[0].name, files: [...records.map((r) => r.file), ...corrupt.map((c) => c.file)] });
    }
    if (corrupt.length === 1) fail("LEASE_CORRUPT_RECORD", `Corrupt lease record: ${corrupt[0].reason}`, { file: corrupt[0].file });
  }

  private endpointCheck(record: LeaseFileRecord): void {
    if (record.endpoint !== this.host.endpoint.key) {
      fail("LEASE_ENDPOINT_MISMATCH", `This record uses ADB server ${record.endpoint}, not ${this.host.endpoint.key}`, { recorded: record.endpoint, current: this.host.endpoint.key });
    }
  }

  // --- acquire --------------------------------------------------------------

  private candidates(avds: AvdInfo[], request: AcquireRequest): AvdInfo[] {
    if (request.avd !== undefined) return avds.filter((avd) => sameName(avd.name, request.avd!));
    const special = new Set(["wear", "tv", "auto"]);
    return avds.filter((avd) => (request.api === undefined || avd.api === request.api)
      && (request.form === undefined ? !special.has(avd.form) : avd.form === request.form)
      && (request.playStore === undefined || avd.playStore === request.playStore));
  }

  private async classify(s: Section, avd: AvdInfo, request: AcquireRequest): Promise<Classification> {
    await this.reconcile(s, avd.path);
    const { records, corrupt } = s.of(avd.path);
    if (records.length + corrupt.length > 1) {
      return { kind: "blocked", failure: failure("LEASE_CONFLICTING_RECORDS", `${avd.name} has more than one record`, { avd: avd.name, files: [...records.map((r) => r.file), ...corrupt.map((c) => c.file)] }) };
    }
    if (corrupt.length === 1) return { kind: "blocked", failure: failure("LEASE_CORRUPT_RECORD", `${avd.name} has a corrupt record: ${corrupt[0].reason}`, { file: corrupt[0].file }) };
    const stored = records[0];
    const record = stored?.record;
    const listed = await s.see.listedFor(avd.path);
    const running = await s.see.isRunning(avd.path, s.records);
    const portOk = (serial: string) => request.port === undefined || serial === `emulator-${request.port}`;
    let replaced: StoredRecord | undefined;

    if (record?.kind === "idle") {
      if (record.endpoint !== this.host.endpoint.key) return { kind: "blocked", failure: failure("LEASE_ENDPOINT_MISMATCH", `${avd.name} is idle on another ADB server`, { recorded: record.endpoint }) };
      if (await s.inRecordedSession(record) && portOk(record.serial)) return { kind: "handoff", idle: stored };
      replaced = stored;
    } else if (record?.kind === "lease") {
      const stale = s.staleReason(record);
      if (stale === null) return { kind: "held", failure: failure("LEASE_HELD", `${avd.name} is leased`, { avd: record.avd, holder: this.holder(s, record), retryable: true }) };
      if (!request.reclaim) return { kind: "held", failure: failure("LEASE_HELD", `${avd.name} has a stale lease (${stale})`, { avd: record.avd, holder: this.holder(s, record), retryable: true }) };
      if (record.endpoint !== this.host.endpoint.key) return { kind: "blocked", failure: failure("LEASE_ENDPOINT_MISMATCH", `${avd.name}'s stale lease uses another ADB server`, { recorded: record.endpoint }) };
      if (record.state === "stopping") {
        if (!(await s.finishStopping(stored))) return { kind: "blocked", failure: failure("LEASE_NOT_GONE", `${avd.name}'s stopping emulator is not confirmed gone`, { avd: avd.name, recover: true }) };
        s.remove(s.require(record.id));
        return { kind: "boot" };
      }
      let state: DeviceState;
      try {
        state = await s.deviceState(record);
      } catch (error) {
        // Cannot tell whose emulator runs: its record is what recover needs to stop it.
        if (!isFailure(error)) throw error;
        return { kind: "blocked", failure: failure("ADB_QUERY_FAILED", `${avd.name}'s stale lease cannot be checked: ${error.message}`, { ...error.details, serial: record.serial }) };
      }
      if (state === "own-unregistered") return { kind: "blocked", failure: failure("LEASE_NOT_GONE", `${avd.name}'s stale launch is alive but never registered`, { avd: avd.name, recover: true }) };
      if (running) {
        if (listed.length === 0) return { kind: "skipped", failure: failure("LEASE_HELD", `${avd.name} is starting or stopping`, { retryable: true }) };
        if (!request.takeRunning) return { kind: "blocked", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} is running without a lease`, { avd: avd.name, reclaiming: true }) };
        if (!portOk(listed[0].serial)) return { kind: "blocked", failure: failure("LEASE_PORT_BUSY", `${avd.name} runs on ${listed[0].serial}`, { serial: listed[0].serial }) };
        return { kind: "adopt", serial: listed[0].serial, replaced: stored };
      }
      if (!(await s.gone(record))) return { kind: "blocked", failure: failure("LEASE_NOT_GONE", `${avd.name}'s stale emulator is not confirmed gone`, { avd: avd.name, recover: true }) };
      return { kind: "boot", replaced: stored };
    } else if (record) {
      return { kind: "reserved", failure: failure("LEASE_RESERVED", `${avd.name} is reserved by an ordinary or SDK operation`, { avd: avd.name, retryable: true }) };
    }

    // No record (or an idle record being replaced).
    if (running) {
      if (listed.length === 0) return { kind: "skipped", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} is starting or stopping`, { retryable: true }) };
      if (request.avd === undefined) return { kind: "skipped", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} runs unleased`, { retryable: true }) };
      if (!request.takeRunning) return { kind: "blocked", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} is running without a lease`, { avd: avd.name }) };
      if (!portOk(listed[0].serial)) return { kind: "blocked", failure: failure("LEASE_PORT_BUSY", `${avd.name} runs on ${listed[0].serial}`, { serial: listed[0].serial }) };
      return { kind: "adopt", serial: listed[0].serial, replaced };
    }
    return { kind: "boot", replaced };
  }

  private newLease(avd: AvdInfo, request: AcquireRequest, serial: string, port: number, launch: Launch | null, replaced?: StoredRecord, expected: Session | null = null): LeaseRecord {
    const now = this.host.now();
    return {
      schema: 2, kind: "lease", id: this.host.randomHex(), avd: avd.name, path: avd.path, state: "booting",
      endpoint: this.host.endpoint.key, serial, port, note: null, createdAt: iso(now), updatedAt: iso(now),
      owner: { label: request.owner?.label ?? null, worktree: request.owner?.worktree ?? null, host: request.owner?.host ?? this.host.thisHost() },
      purpose: request.purpose, acquiredAt: iso(now), expiresAt: iso(now + (request.ttlSeconds ?? 3600) * 1000), pinned: request.port !== undefined,
      replaces: replaced?.record.id ?? null, launch, session: null, expected,
    };
  }

  async acquire(request: AcquireRequest): Promise<AcquireResult> {
    if ((request.takeRunning || request.reclaim) && request.avd === undefined) fail("INVALID_ARGUMENT", "--take-running and --reclaim require --avd");
    validateCallerOptions(request.options ?? []);
    const deadline = this.host.now() + (request.waitSeconds ?? 0) * 1000;
    for (;;) {
      const outcome = await this.section(async (s, avds) => {
        const candidates = this.candidates(avds, request);
        if (candidates.length === 0) fail("LEASE_NO_MATCHING_AVD", "No AVD on this host meets the request");
        await s.see.adb();
        await s.see.ps();
        const seen = new Set<string>();
        const results: Array<{ avd: AvdInfo; c: Classification }> = [];
        for (const avd of candidates) {
          if (seen.has(avd.path)) continue;
          seen.add(avd.path);
          try {
            results.push({ avd, c: await this.classify(s, avd, request) });
          } catch (error) {
            if (request.avd !== undefined || !isFailure(error)) throw error;
            results.push({ avd, c: { kind: "blocked", failure: error } });
          }
        }
        if (request.avd !== undefined) {
          const { c } = results[0];
          if (c.kind === "blocked") throw c.failure;
          if (c.kind === "held" || c.kind === "reserved" || c.kind === "skipped") return { retry: c.failure };
        }
        const chosen = results.find((r) => r.c.kind === "handoff") ?? results.find((r) => r.c.kind === "boot" || r.c.kind === "adopt");
        if (!chosen) {
          const excluded = results.filter((r) => r.c.kind === "blocked").map((r) => ({ avd: r.avd.name, code: (r.c as { failure: LeaseFailure }).failure.code }));
          const retryable = results.find((r) => r.c.kind !== "blocked");
          if (!retryable) fail("LEASE_NONE_AVAILABLE", "No matching AVD is available", { excluded });
          return { retry: failure("LEASE_NONE_AVAILABLE", "No matching AVD is free right now", { excluded, retryable: true }) };
        }
        return { claim: await this.claim(s, chosen.avd, chosen.c, request) };
      });
      if (outcome.claim) return this.complete(outcome.claim, request);
      if (this.host.now() >= deadline) throw outcome.retry;
      await this.host.sleep(10_000);
    }
  }

  private async claim(s: Section, avd: AvdInfo, c: Classification, request: AcquireRequest): Promise<{ id: string; launchId: string | null; adopted: boolean; reclaimed: string | null }> {
    if (c.kind === "handoff") {
      const idle = c.idle.record as Extract<LeaseFileRecord, { kind: "idle" }>;
      const lease = this.newLease(avd, request, idle.serial, idle.port, null, c.idle, idle.session);
      s.replace(c.idle, lease);
      return { id: lease.id, launchId: null, adopted: true, reclaimed: null };
    }
    if (c.kind === "adopt") {
      const port = Number(c.serial.replace("emulator-", ""));
      const lease = this.newLease(avd, request, c.serial, port, null, c.replaced);
      s.replace(c.replaced, lease);
      return { id: lease.id, launchId: null, adopted: true, reclaimed: c.replaced?.record.kind === "lease" ? c.replaced.record.id : null };
    }
    if (c.kind !== "boot") throw new Error("unreachable");
    const exclude = new Set(c.replaced ? [c.replaced.record.id] : []);
    const port = await s.allocatePort(request.port ?? null, exclude);
    const options = managedOptions(LEASE_START_OPTIONS, { window: !!request.window, audio: !!request.audio }, request.options ?? []);
    const launch = await this.intentLaunch(s, avd.name, "lease", options);
    const lease = this.newLease(avd, request, `emulator-${port}`, port, launch, c.replaced);
    s.replace(c.replaced, lease);
    await this.runLaunch(s, lease.id, avd.name, port, { createdHere: true });
    return { id: lease.id, launchId: launch.id, adopted: false, reclaimed: c.replaced?.record.kind === "lease" ? c.replaced.record.id : null };
  }

  // --- launching ------------------------------------------------------------

  async intentLaunch(s: Section, avd: string, mode: string, options: string[]): Promise<Launch> {
    const binaries = this.host.binaries(options);
    const id = this.host.randomHex();
    return {
      id, mode, pid: null, pgid: null, startSec: null, startUsec: null, hostBoot: await s.see.hostBoot(),
      launcher: { path: binaries.launcher, sha256: await this.host.sha256(binaries.launcher) },
      qemu: { path: binaries.qemu, sha256: await this.host.sha256(binaries.qemu) },
      options, log: this.host.logPath(avd, id), phase: "intent", registered: false,
    };
  }

  /** Steps 2–4 of Launch, for a record already written with phase intent. */
  async runLaunch(s: Section, id: string, avd: string, port: number, opts: { createdHere: boolean }): Promise<void> {
    const update = (change: (launch: Launch) => void) => {
      const stored = s.require(id);
      const record = structuredClone(stored.record) as LeaseFileRecord & { launch: Launch };
      change(record.launch);
      s.write(record);
    };
    const launch = (s.require(id).record as { launch: Launch }).launch;
    const launched = s.lock.launch(
      { program: launch.launcher.path, args: ["-avd", avd, "-port", String(port), ...launch.options], env: { ANDROID_ADB_SERVER_PORT: String(this.host.endpoint.port), ANDROID_AVD_HOME: this.deps.avdHome }, log: launch.log },
      {
        identified: (identity) => update((l) => { l.pid = identity.pid; l.pgid = identity.pgid; l.startSec = identity.startSec; l.startUsec = identity.startUsec; l.phase = "identified"; }),
        granted: () => update((l) => { l.phase = "granted"; }),
      },
    );
    let outcome: LaunchOutcome;
    try {
      outcome = await launched;
    } catch (error) {
      // Before the launcher was identified the helper was refused, so nothing ran: the
      // record this operation created goes, and an existing lease is marked failed.
      const stored = s.find(id);
      const current = stored && (stored.record as { launch: Launch | null }).launch;
      if (stored && current?.id === launch.id && current.phase === "intent") {
        if (opts.createdHere) s.remove(stored);
        else s.write(withState(stored.record, "failed", { note: "launch helper failed" }));
      }
      throw error;
    }
    if (outcome.kind === "exec-failed") {
      update((l) => { l.phase = "exec-failed"; });
      const stored = s.require(id);
      if (opts.createdHere) s.remove(stored);
      else s.write(withState(stored.record, "failed", { note: "launch failed to exec" }));
      fail("EMULATOR_START_FAILED", `The emulator failed to start (errno ${outcome.errno})`, { errno: outcome.errno });
    }
    update((l) => { l.phase = "possibly-launched"; });
  }

  /** Registration and boot wait, unlocked. `booted` means registered, for ordinary starts. */
  async awaitBoot(id: string, launch: Launch, serial: string, path: string, timeoutMs: number, untilBooted: boolean): Promise<"booted" | "timeout" | "exited"> {
    const end = this.host.now() + timeoutMs;
    const exited = this.exitWatch(launch, path);
    let registered = false;
    for (;;) {
      try {
        const devices = await this.host.adbDevices();
        const device = devices.find((d) => d.serial === serial); // an offline guest is registered too
        if (device && (await this.host.resolveAvd(await this.host.avdName(serial))) === path) {
          if (!registered) registered = await this.markRegistered(id, launch.id);
          if (registered && !untilBooted) return "booted";
          if (registered) {
            const prop = await this.host.shell(serial, "getprop sys.boot_completed");
            if (prop.exitCode === 0 && prop.stdout.trim() === "1") return "booted";
          }
        }
      } catch (error) {
        // A replaced or removed record ends the wait: its caller decides what that means.
        if (isFailure(error) && (error.code === "LEASE_NOT_FOUND" || error.code === "LEASE_STORE_ERROR")) throw error;
        // Otherwise the device is not up yet.
      }
      if (await exited()) return "exited";
      if (this.host.now() >= end) return "timeout";
      await this.host.sleep(3_000);
    }
  }

  /**
   * A check to call on every poll, unlocked: has the launch exited? Yes only when two polls in a
   * row find neither the launcher nor a member of its group, and a section then finds the
   * same and no emulator of the directory. A failed read is not an exit.
   */
  private exitWatch(launch: Launch, path: string): () => Promise<boolean> {
    let missed = 0;
    const missing = async (see: Observation) => !(await see.ownLaunchAlive(launch));
    const orCannotTell = async (look: () => Promise<boolean>) => {
      try {
        return await look();
      } catch (error) {
        if (!isFailure(error)) throw error;
        return false;
      }
    };
    return async () => {
      missed = await orCannotTell(() => missing(new Observation(this.host, () => []))) ? missed + 1 : 0;
      if (missed < 2) return false;
      missed = 0;
      return orCannotTell(() => this.section(async (s) => await missing(s.see) && !(await s.see.isRunning(path, s.records)), { exempt: true }));
    };
  }

  private async markRegistered(id: string, launchId: string): Promise<boolean> {
    return this.section(async (s) => {
      const stored = s.find(id);
      const record = stored?.record as (Placed & { launch: Launch | null }) | undefined;
      if (!record || record.launch?.id !== launchId) fail("LEASE_NOT_FOUND", "The record was replaced during the boot", { record: id });
      if (record.launch.registered) return true;
      if (!(await s.see.ownLaunchRegistered(record, s.records))) return false;
      const next = structuredClone(record);
      next.launch!.registered = true;
      s.write(next);
      return true;
    }, { exempt: true });
  }

  private async complete(claim: { id: string; launchId: string | null; adopted: boolean; reclaimed: string | null }, request: AcquireRequest): Promise<AcquireResult> {
    const timeoutMs = (request.bootTimeoutSeconds ?? 180) * 1000;
    const record = await this.section(async (s) => s.require(claim.id).record as LeaseRecord, { exempt: true });
    if (claim.launchId !== null) {
      if (record.launch?.id !== claim.launchId) fail("LEASE_NOT_FOUND", `Lease ${claim.id} was replaced during the boot`, { lease: claim.id });
      const outcome = await this.awaitBoot(claim.id, record.launch, record.serial, record.path, timeoutMs, true);
      if (outcome !== "booted") await this.bootFailed(claim.id, claim.launchId, false, outcome);
    }
    const ready = await this.finalize(claim.id, claim.launchId);
    const expires = Date.parse(ready.expiresAt);
    return {
      lease: ready.id, avd: ready.avd, serial: ready.serial, endpoint: ready.endpoint,
      expiresAt: ready.expiresAt, expiresInSeconds: Math.floor((expires - this.host.now()) / 1000),
      adopted: claim.adopted, reclaimed: claim.reclaimed,
      launch: ready.launch ? { id: ready.launch.id, pid: ready.launch.pid, log: ready.launch.log } : null,
    };
  }

  /** Finalize (continuation section). */
  async finalize(id: string, launchId: string | null): Promise<LeaseRecord> {
    return this.section(async (s) => {
      const stored = s.find(id);
      const record = stored?.record as LeaseRecord | undefined;
      if (!record || record.kind !== "lease" || (record.launch?.id ?? null) !== launchId) fail("LEASE_NOT_FOUND", `Lease ${id} was replaced during the boot`, { lease: id });
      if (record.state !== "booting") {
        if (record.state === "stopping" && (await s.finishStopping(stored!))) s.remove(s.require(id));
        fail("LEASE_NOT_READY", `Lease ${id} is ${record.state}; leaving it alone`, { lease: id, state: record.state });
      }
      const expected = record.expected;
      const giveUp = async (code: "LEASE_BOOT_UNCONFIRMED" | "LEASE_MARKER_FAILED", message: string): Promise<never> => {
        if (expected) {
          const current = s.require(id);
          let still = false;
          try { still = await s.see.inSession(record.serial, record.path, expected, s.records); } catch { still = false; }
          if (still) {
            const idle: LeaseFileRecord = { schema: 2, kind: "idle", id: `idle-${this.host.randomHex()}`, avd: record.avd, path: record.path, state: "idle", endpoint: record.endpoint, serial: record.serial, port: record.port, note: `handoff to ${id} failed`, createdAt: iso(this.host.now()), updatedAt: iso(this.host.now()), session: expected, releasedBy: id };
            s.write(idle);
            if (idle.avd === record.avd) { /* same file: the idle record replaced the lease */ } else s.remove(current);
          } else {
            s.write(withState(record as LeaseFileRecord, "failed", { session: null, note: message }));
          }
          if (still) fail("LEASE_HANDOFF_FAILED", `${record.avd} could not be handed over: ${message}`, { lease: id, avd: record.avd });
          fail(code, `${message}; lease ${id} marked failed`, { lease: id });
        }
        const { expected: _e, ...rest } = record;
        void _e;
        s.write(withState(rest as LeaseFileRecord, "failed", { session: null, note: message }));
        fail(code, `${message}; lease ${id} marked failed`, { lease: id });
      };
      let session: Session;
      try {
        const listed = await s.see.listedFor(record.path);
        if (!listed.some((entry) => entry.serial === record.serial)) return giveUp("LEASE_BOOT_UNCONFIRMED", `${record.serial} does not run ${record.avd}`);
        if (record.launch && !(await s.ownLaunchRegistered(record))) return giveUp("LEASE_BOOT_UNCONFIRMED", `${record.serial} is not served by this lease's launch`);
        const before = await s.see.bootId(record.serial);
        const write = await s.see.shell(record.serial, `echo ${id} > ${MARKER} && cat ${MARKER}`).catch((error: unknown) => {
          if (isFailure(error, "ADB_QUERY_FAILED")) return null;
          throw error;
        });
        if (write === null || write.exitCode !== 0 || write.stdout.trim() !== id) return giveUp("LEASE_MARKER_FAILED", `Could not write the lease marker on ${record.serial}`);
        const after = await s.see.bootId(record.serial);
        if (after !== before) return giveUp("LEASE_BOOT_UNCONFIRMED", `${record.serial} rebooted during finalization`);
        const process = await s.see.emulatorProcess(record.serial, record.path, s.records);
        session = { bootId: after, process: process.identity };
      } catch (error) {
        if (isFailure(error) && (error.code === "LEASE_HANDOFF_FAILED" || error.code === "LEASE_BOOT_UNCONFIRMED" || error.code === "LEASE_MARKER_FAILED")) throw error;
        return giveUp("LEASE_BOOT_UNCONFIRMED", `Could not confirm the boot of ${record.serial}: ${(error as Error).message ?? (error as LeaseFailure).message}`);
      }
      if (expected && !sameSession(session, expected)) return giveUp("LEASE_BOOT_UNCONFIRMED", "the idle boot changed before the handoff");
      const { expected: _x, ...rest } = record;
      void _x;
      const ready = { ...rest, state: "ready", session } as LeaseRecord;
      s.write(ready);
      if (Date.parse(ready.expiresAt) <= this.host.now()) {
        fail("LEASE_EXPIRED", `Lease ${id} on ${ready.serial} expired while booting; renew it before use`, { lease: id, serial: ready.serial });
      }
      return ready;
    }, { exempt: true });
  }

  /** The boot timed out, or its emulator exited (continuation section). Always throws. */
  async bootFailed(id: string, launchId: string, restarted: boolean, cause: "timeout" | "exited"): Promise<never> {
    return this.section(async (s) => {
      const stored = s.find(id);
      const record = stored?.record as LeaseRecord | undefined;
      if (!record || record.launch?.id !== launchId) fail("LEASE_NOT_FOUND", `Lease ${id} was replaced during the boot`, { lease: id });
      const { log } = record.launch;
      const [code, what] = cause === "exited"
        ? ["EMULATOR_START_FAILED", `${record.avd}'s emulator exited before it finished booting`] as const
        : ["EMULATOR_BOOT_TIMEOUT", `${record.avd} did not boot in time`] as const;
      const note = cause === "exited" ? "emulator exited during its boot" : "boot timed out";
      const failed = (details: Record<string, unknown> = {}) => fail(code, what,
        { lease: id, avd: record.avd, leaseKept: s.find(id) !== undefined, log, ...(cause === "exited" ? { exited: true } : {}), ...details });
      // Another operation has taken over. What it left may be a launch that restart and release refuse.
      const takenOver = async () => {
        const kept = s.find(id)?.record as LeaseRecord | undefined;
        if (!kept?.launch || kept.launch.registered) return failed();
        const barrier = await s.goneOnce(kept).catch((error: unknown) => {
          if (!isFailure(error)) throw error;
          return "not-yet";
        });
        return failed(barrier === "gone" ? {} : { recover: true });
      };
      if (record.state === "stopping") {
        if (await s.finishStopping(stored!)) s.remove(s.require(id));
        return takenOver();
      }
      if (record.state !== "booting") return takenOver();
      const finishWithoutDevice = () => {
        const current = s.require(id);
        if (restarted) s.write(withState(current.record, "failed", { session: null, note }));
        else s.remove(current);
      };
      let state: DeviceState | "cannot-tell";
      try { state = await s.deviceState(record); } catch (error) { if (!isFailure(error)) throw error; state = "cannot-tell"; }
      if (state === "own-registered") {
        if (!(await s.stop(stored!, state))) fail("LEASE_NOT_GONE", `${what} and is not confirmed gone`, { lease: id, avd: record.avd, log, recover: true });
        finishWithoutDevice();
        return failed();
      }
      if (state === "foreign" || (state === "absent" && (await s.gone(record)))) {
        finishWithoutDevice();
        return failed();
      }
      const { expected: _e, ...rest } = record;
      void _e;
      s.write(withState(rest as LeaseFileRecord, "failed", { session: null, note }));
      return failed({ recover: true });
    }, { exempt: true });
  }

  private leaseOf(s: Section, id: string): StoredRecord & { record: LeaseRecord } {
    const stored = s.find(id);
    const phone = stored ? undefined : this.phones.phoneOf(id);
    if (phone !== undefined) fail("LEASE_WRONG_DEVICE", `Lease ${id} holds a phone, not an emulator`, { lease: id, phone });
    if (!stored || stored.record.kind !== "lease") fail("LEASE_NOT_FOUND", `No lease ${id}`, { lease: id });
    return stored as StoredRecord & { record: LeaseRecord };
  }

  /** The state of the caller's own lease; a failure to tell names that lease. */
  private async ownState(s: Section, record: LeaseRecord): Promise<DeviceState> {
    try {
      return await s.deviceState(record);
    } catch (error) {
      if (isFailure(error)) fail(error.code, error.message, { ...error.details, lease: record.id });
      throw error;
    }
  }

  private expiry(record: LeaseRecord) {
    return { expiresAt: record.expiresAt, expiresInSeconds: Math.floor((Date.parse(record.expiresAt) - this.host.now()) / 1000) };
  }

  // --- check ----------------------------------------------------------------

  async check(request: { lease: string; serial?: string; avds?: string[] }) {
    return this.section(async (s, avds) => {
      const { record } = await this.verifyHeld(s, avds, request);
      return { lease: record.id, avd: record.avd, serial: record.serial, bootId: record.session.bootId, ...this.expiry(record) };
    }, { exempt: true });
  }

  /** `lease check`'s device checks, inside the caller's section. */
  private async verifyHeld(s: Section, avds: AvdInfo[], request: { lease: string; serial?: string; avds?: string[] }) {
    const { record } = this.leaseOf(s, request.lease);
    this.conflictCheck(s, record.path);
    this.endpointCheck(record);
    if (record.state !== "ready") fail("LEASE_NOT_READY", `Lease ${record.id} is ${record.state}`, { lease: record.id, state: record.state });
    if (request.avds?.length && !request.avds.some((name) => sameName(name, record.avd) || avds.some((avd) => sameName(avd.name, name) && avd.path === record.path))) {
      fail("LEASE_WRONG_DEVICE", `Lease ${record.id} holds ${record.avd}`, { lease: record.id, avd: record.avd });
    }
    if (request.serial !== undefined && request.serial !== record.serial) fail("LEASE_WRONG_DEVICE", `Lease ${record.id} holds ${record.serial}`, { lease: record.id, serial: record.serial });
    const listed = await s.see.listedFor(record.path);
    if (!listed.some((entry) => entry.serial === record.serial)) {
      // Its recorded process still runs: it is only out of ADB's sight, as after a server restart.
      if (await s.see.matches(record.session.process)) fail("ADB_QUERY_FAILED", `${record.avd} still runs but ADB does not list ${record.serial} right now; retry`, { lease: record.id, serial: record.serial });
      fail("LEASE_WRONG_DEVICE", `${record.serial} does not run ${record.avd}`, { lease: record.id });
    }
    const process = await s.see.emulatorProcess(record.serial, record.path, s.records);
    if (process.identity.pid !== record.session.process.pid || process.identity.startSec !== record.session.process.startSec || process.identity.startUsec !== record.session.process.startUsec) {
      fail("LEASE_WRONG_DEVICE", `${record.serial} is served by another emulator process`, { lease: record.id });
    }
    // The emulator is this lease's; a guest that does not answer is hung, which only its holder can fix.
    const guest = async <T>(read: () => Promise<T>): Promise<T> => {
      try {
        return await read();
      } catch (error) {
        if (isFailure(error)) fail("LEASE_BOOT_UNCONFIRMED", error.message, { ...error.details, lease: record.id });
        throw error;
      }
    };
    const marker = await guest(() => s.see.shell(record.serial, `cat ${MARKER} 2>/dev/null`));
    if (marker.stdout.trim() !== record.id) fail("LEASE_MARKER_MISMATCH", `The marker on ${record.serial} names another lease`, { lease: record.id });
    const bootId = await guest(() => s.see.bootId(record.serial));
    if (bootId !== record.session.bootId) fail("LEASE_REBOOTED", `${record.serial} booted again since lease ${record.id} took it`, { lease: record.id, avd: record.avd });
    if (Date.parse(record.expiresAt) <= this.host.now()) fail("LEASE_EXPIRED", `Lease ${record.id} expired; renew it`, { lease: record.id, serial: record.serial });
    return { record };
  }

  // --- renew ----------------------------------------------------------------

  async renew(request: { lease: string; ttlSeconds?: number }) {
    return this.section(async (s) => {
      const { record } = this.leaseOf(s, request.lease);
      const next = { ...record, expiresAt: iso(this.host.now() + (request.ttlSeconds ?? 3600) * 1000) } as LeaseRecord;
      s.write(next);
      return { lease: next.id, avd: next.avd, ...this.expiry(next) };
    }, { exempt: true });
  }

  /** Classifies for an operation asked to stop: on a read failure, mark stopping and reclassify. */
  private async stopClassify(s: Section, stored: StoredRecord): Promise<{ stored: StoredRecord; state: DeviceState }> {
    try {
      return { stored, state: await s.deviceState(stored.record as Placed) };
    } catch (error) {
      if (!isFailure(error, "LEASE_BOOT_UNCONFIRMED")) throw error;
      const marked = s.markStopping(stored);
      return { stored: marked, state: await s.deviceState(marked.record as Placed) };
    }
  }

  // --- release --------------------------------------------------------------

  async release(request: { lease: string; stop?: boolean }) {
    return this.section((s) => this.releaseIn(s, request), { exempt: true });
  }

  private async releaseIn(s: Section, request: { lease: string; stop?: boolean }): Promise<{ released: string; avd: string; stopped: boolean }> {
    let stored: StoredRecord = this.leaseOf(s, request.lease);
    const record = stored.record as LeaseRecord;
    this.endpointCheck(record);
    await this.reconcile(s, record.path);
    this.conflictCheck(s, record.path);
    stored = s.require(record.id);
    const done = (stopped: boolean) => ({ released: record.id, avd: record.avd, stopped });
    const notGone = (current: StoredRecord) => {
      const latest = s.find(current.record.id);
      if (latest && latest.record.state !== "stopping") s.write(withState(latest.record, "failed", { note: "not confirmed gone" }));
      fail("LEASE_NOT_GONE", `${record.avd} is not confirmed gone; the lease is kept`, { lease: record.id, avd: record.avd, recover: true });
    };
    if (record.state === "stopping") {
      if (!(await s.finishStopping(stored))) notGone(stored);
      s.remove(s.require(record.id));
      return done(true);
    }
    let state: DeviceState;
    if (request.stop) ({ stored, state } = await this.stopClassify(s, stored));
    else state = await this.ownState(s, record);
    if (stored.record.state === "stopping" && state !== "ours") {
      // Marked by stopClassify: finish through F.
      if (!(await s.finishStopping(stored))) notGone(stored);
      s.remove(s.require(record.id));
      return done(true);
    }
    switch (state) {
      case "ours":
      case "own-registered":
        if (state === "ours" && !request.stop) {
          await s.clearMarker(record.serial, record.id);
          const idle: LeaseFileRecord = { schema: 2, kind: "idle", id: `idle-${this.host.randomHex()}`, avd: record.avd, path: record.path, state: "idle", endpoint: record.endpoint, serial: record.serial, port: record.port, note: null, createdAt: iso(this.host.now()), updatedAt: iso(this.host.now()), session: record.session!, releasedBy: record.id };
          s.write(idle);
          return done(false);
        }
        if (!(await s.stop(stored, state))) notGone(stored);
        s.remove(s.require(record.id));
        return done(true);
      case "own-unregistered":
        s.write(withState(record as LeaseFileRecord, "failed", { note: "launch never registered" }));
        return fail("LEASE_NOT_GONE", `${record.avd}'s launch never registered`, { lease: record.id, avd: record.avd, recover: true });
      case "foreign":
        s.remove(stored);
        return done(false);
      case "absent":
        if (!(await s.gone(record))) notGone(stored);
        s.remove(s.require(record.id));
        return done(false);
    }
  }

  // --- restart --------------------------------------------------------------

  async restart(request: { lease: string; window?: boolean; audio?: boolean; bootTimeoutSeconds?: number; options?: string[] }) {
    const options = managedOptions(LEASE_START_OPTIONS, { window: !!request.window, audio: !!request.audio }, request.options ?? []);
    const claim = await this.section((s) => this.claimRestart(s, request.lease, options));
    return this.completeRestart(claim, request.bootTimeoutSeconds);
  }

  /** Stops the lease's emulator and launches it again, in the caller's section. */
  private async claimRestart(s: Section, lease: string, options: string[]) {
    let stored: StoredRecord = this.leaseOf(s, lease);
    const record = stored.record as LeaseRecord;
    if (Date.parse(record.expiresAt) <= this.host.now()) fail("LEASE_EXPIRED", `Lease ${record.id} expired; renew it`, { lease: record.id, serial: record.serial });
    this.endpointCheck(record);
    await this.reconcile(s, record.path);
    this.conflictCheck(s, record.path);
    stored = s.require(record.id);
    const notGone = () => fail("LEASE_NOT_GONE", `${record.avd} is not confirmed gone; the lease is kept`, { lease: record.id, avd: record.avd, recover: true });
    // Before anything is stopped: a launch that cannot be prepared must cost nothing.
    const launch = await this.intentLaunch(s, record.avd, "lease", options);
    if (record.state === "stopping") {
      if (!(await s.finishStopping(stored))) notGone();
    } else {
      const classified = await this.stopClassify(s, stored);
      stored = classified.stored;
      const state = classified.state;
      if (stored.record.state === "stopping") {
        // Marked because the session could not be read: finish through F.
        if (state === "own-unregistered") fail("LEASE_NOT_GONE", `${record.avd}'s launch never registered`, { lease: record.id, avd: record.avd, recover: true });
        if (!(await s.finishStopping(stored))) notGone();
      } else if (state === "ours" || state === "own-registered") {
        if (!(await s.stop(stored, state))) notGone();
      } else if (state === "own-unregistered") {
        s.write(withState(s.require(record.id).record, "failed", { note: "launch never registered" }));
        return fail("LEASE_NOT_GONE", `${record.avd}'s launch never registered`, { lease: record.id, avd: record.avd, recover: true });
      } else if (state === "foreign") {
        fail("LEASE_WRONG_DEVICE", `${record.avd} now runs another emulator; leaving it alone`, { lease: record.id });
      } else if (!(await s.gone(record))) notGone();
    }
    const current = s.require(record.id).record as LeaseRecord;
    const exclude = new Set([record.id]);
    let port = current.port;
    if (!(await s.portAvailable(port, exclude))) {
      if (current.pinned) fail("LEASE_PORT_BUSY", `Pinned port ${port} is not free; the lease is kept`, { lease: record.id, port });
      port = await s.allocatePort(null, exclude);
    }
    const { stoppingSince: _st, expected: _ex, ...rest } = current as LeaseRecord & { stoppingSince?: string; expected?: Session | null };
    void _st; void _ex;
    s.write({ ...rest, state: "booting", serial: `emulator-${port}`, port, session: null, expected: null, note: null, replaces: null, launch } as LeaseFileRecord);
    await this.runLaunch(s, record.id, current.avd, port, { createdHere: false });
    const launched = (s.require(record.id).record as { launch: Launch }).launch;
    return { id: record.id, launch: launched, serial: `emulator-${port}`, path: current.path };
  }

  private async completeRestart(claim: { id: string; launch: Launch; serial: string; path: string }, bootTimeoutSeconds = 180) {
    const outcome = await this.awaitBoot(claim.id, claim.launch, claim.serial, claim.path, bootTimeoutSeconds * 1000, true);
    if (outcome !== "booted") await this.bootFailed(claim.id, claim.launch.id, true, outcome);
    const ready = await this.finalize(claim.id, claim.launch.id);
    return { lease: ready.id, avd: ready.avd, serial: ready.serial, ...this.expiry(ready), launch: ready.launch ? { id: ready.launch.id, pid: ready.launch.pid, log: ready.launch.log } : null };
  }

  // --- recover --------------------------------------------------------------

  async recover(request: { avd: string }) {
    return this.section(async (s, avds) => {
      const avd = findAvd(avds, request.avd);
      let path = avd?.path;
      if (!path) {
        // NAME resolves to no AVD. A record filed under it whose path is still a current
        // AVD's directory belongs to that directory; the rest are orphans.
        const filed = s.fleet.records.filter((r) => sameName(r.name, request.avd));
        path = filed.find((r) => avds.some((a) => a.path === r.record.path))?.record.path;
        if (!path) {
          const corrupt = s.fleet.corrupt.filter((c) => sameName(c.name, request.avd));
          if (filed.length + corrupt.length === 0) fail("LEASE_NOT_FOUND", `No AVD or record named ${request.avd}`);
          return this.recoverOrphans(s, request.avd, filed, corrupt);
        }
      }
      const before = s.of(path);
      if (before.records.length + before.corrupt.length === 0) fail("LEASE_NOT_FOUND", `${request.avd} has no records`);
      // When the host cannot tell, recover still acts on exact recorded identities.
      await this.reconcile(s, path).catch((error) => { if (!isFailure(error, "ADB_QUERY_FAILED")) throw error; });
      const { records, corrupt } = s.of(path);
      const reconciled: RecoverEntry[] = before.records.filter((b) => !s.find(b.record.id)).map((b) => ({ kind: b.record.kind, id: b.record.id, file: b.file, action: "removed", code: null, state: b.record.state, signaled: [], inconsistent: null, groupMembers: [] }));
      const entries: RecoverEntry[] = [...reconciled, ...corrupt.map((c) => ({ kind: "corrupt", id: c.name, file: c.file, action: "skipped" as const, code: "LEASE_CORRUPT_RECORD", state: null, signaled: [], inconsistent: null, groupMembers: [] }))];
      for (const original of records) {
        await this.recoverRecord(s, original, entries, async (entry) => {
          const record = original.record as Placed;
          let state: DeviceState | "cannot-tell";
          let currentId = record.id;
          try {
            state = await s.deviceState(record);
          } catch (error) {
            if (!isFailure(error)) throw error;
            const ownLaunch = "launch" in record ? (record.launch as Launch | null) : null;
            // A launch whose liveness cannot be read is kept like an unreadable device.
            if (isFailure(error, "ADB_QUERY_FAILED") && !(await s.see.ownLaunchAlive(ownLaunch))) {
              entry.code = "ADB_QUERY_FAILED";
              return;
            }
            // Marking may replace the record (an idle record becomes ordinary/stopping with a new id).
            const marked = s.markStopping(original);
            currentId = marked.record.id;
            try { state = await s.deviceState(marked.record as Placed); } catch (again) { if (!isFailure(again)) throw again; state = "cannot-tell"; }
          }
          if (state === "foreign" && s.require(currentId).record.state !== "stopping") {
            s.remove(s.require(currentId));
            entry.action = "discarded";
            return;
          }
          const stored = s.markStopping(s.require(currentId));
          entry.id = stored.record.id;
          entry.kind = stored.record.kind;
          const current = stored.record as Placed;
          const launch = "launch" in current ? (current.launch as Launch | null) : null;
          const killable = launch ? state === "ours" || state === "own-registered" : await s.processMatches(current).catch(noKill);
          if (killable) {
            await s.kill(current.serial);
            entry.action = "stopped";
          }
          const stillAlive = async () => { s.see.refresh(); return launch !== null && (await s.see.ownLaunchAlive(launch).catch(() => true)); };
          if (launch && (!killable || !(await s.gone(current, 20_000, { containment: true, leaderGone: true }).catch(() => false))) && (await stillAlive())) {
            await this.signalLaunch(s, launch, entry, () => s.gone(current, 20_000, { containment: true, leaderGone: true }).catch(() => false));
          }
          if (await s.gone(current, undefined, { containment: true, leaderGone: true }).catch(() => false)) {
            if (launch && launch.hostBoot === (await s.see.hostBoot())) entry.groupMembers = await s.see.groupMembers(launch.pgid!);
            s.remove(s.require(current.id));
            if (entry.action === "kept") entry.action = "removed";
          } else {
            entry.action = "kept";
            entry.code = "LEASE_NOT_GONE";
          }
        });
      }
      const problem = entries.find((e) => e.action === "skipped" || e.action === "kept");
      if (problem) {
        const remaining = s.of(path).records.length + s.of(path).corrupt.length;
        const code = remaining > 1 ? "LEASE_CONFLICTING_RECORDS" : (problem.code as LeaseFailure["code"]);
        fail(code, `lease recover could not clear every record of ${request.avd}`, { records: entries, files: [...s.of(path).records, ...s.of(path).corrupt].map((r) => r.file), recover: code === "LEASE_NOT_GONE" });
      }
      return { avd: request.avd, recovered: true, records: entries };
    }, { exempt: true });
  }

  /**
   * One record of a recover: its preconditions, then `clear`. Whatever cannot be told
   * about it is reported in its entry, so the other records are still handled.
   */
  private async recoverRecord(s: Section, stored: StoredRecord, entries: RecoverEntry[], clear: (entry: RecoverEntry) => Promise<void>): Promise<void> {
    const record = stored.record;
    const entry: RecoverEntry = { kind: record.kind, id: record.id, file: stored.file, action: "kept", code: null, state: record.state, signaled: [], inconsistent: null, groupMembers: [] };
    entries.push(entry);
    const skip = (code: LeaseFailure["code"]) => { entry.action = "skipped"; entry.code = code; };
    if (record.kind === "lease" && s.staleReason(record) === null) return skip("LEASE_HELD");
    if (record.kind === "ordinary" && record.state === "booting" && Date.parse(record.deadline) > this.host.now()) return skip("LEASE_RESERVED");
    if (record.kind !== "sdk" && record.endpoint !== this.host.endpoint.key) return skip("LEASE_ENDPOINT_MISMATCH");
    try {
      if (record.kind !== "sdk") return await clear(entry);
      if (!(await s.sdkWriterGone(record))) return skip("LEASE_NOT_GONE");
      entry.inconsistent = `${record.operation} of ${record.name} left inconsistent AVD files`;
      if (record.hostBoot === (await s.see.hostBoot())) entry.groupMembers = await s.see.groupMembers(record.pgid);
      s.remove(stored);
      entry.action = "removed";
    } catch (error) {
      if (!isFailure(error, "ADB_QUERY_FAILED")) throw error;
      entry.action = "kept";
      entry.code = "ADB_QUERY_FAILED";
    }
  }

  /** Recover step 4: signals the launch's process group, its identity verified before each signal. */
  private async signalLaunch(s: Section, launch: Launch, entry: RecoverEntry, gone: () => Promise<boolean>): Promise<void> {
    const leader = { pid: launch.pid!, startSec: launch.startSec!, startUsec: launch.startUsec! };
    const verify = async () => (await s.identityMatches(leader)) && (await s.see.groupMembers(launch.pgid!)).length > 0;
    if (!(await verify())) return;
    this.host.signalGroup(launch.pgid!, "SIGTERM");
    entry.signaled.push("SIGTERM");
    if (!(await gone()) && (await verify())) {
      this.host.signalGroup(launch.pgid!, "SIGKILL");
      entry.signaled.push("SIGKILL");
    }
    entry.action = "stopped";
  }

  /**
   * Recover for orphans: records whose path is no current AVD's directory and whose
   * filed name resolves to no AVD. There is no directory to reconcile; each record is
   * handled on its own with its filed name as its only alias.
   */
  private async recoverOrphans(s: Section, name: string, filed: StoredRecord[], corrupt: { name: string; file: string }[]) {
    const entries: RecoverEntry[] = corrupt.map((c) => ({ kind: "corrupt", id: c.name, file: c.file, action: "skipped", code: "LEASE_CORRUPT_RECORD", state: null, signaled: [], inconsistent: null, groupMembers: [] }));
    // The orphan's barrier: nothing ADB lists or `ps` shows runs under its name, and its
    // own launch is not alive.
    const gone = async (launch: Launch | null): Promise<boolean> => {
      s.see.refresh();
      if ((await s.see.adb()).some((entry) => sameName(entry.name, name))) return false;
      if ((await s.see.ps()).some((entry) => Observation.avdArgs(entry.args).some((arg) => sameName(arg, name)))) return false;
      return !(await s.see.ownLaunchAlive(launch));
    };
    const goneWithin = async (launch: Launch | null, ms: number): Promise<boolean> => {
      const end = this.host.now() + ms;
      for (;;) {
        if (await gone(launch).catch(() => false)) return true;
        if (this.host.now() >= end) return false;
        await this.host.sleep(1_000);
      }
    };
    for (const stored of filed) {
      await this.recoverRecord(s, stored, entries, async (entry) => {
        const record = stored.record;
        const launch = "launch" in record ? (record.launch as Launch | null) : null;
        if (await s.see.ownLaunchAlive(launch)) {
          // Step 2 before step 4: `stopping` is written before any signal.
          s.markStopping(stored);
          await this.signalLaunch(s, launch!, entry, () => goneWithin(launch, 20_000));
        }
        if (await goneWithin(launch, entry.signaled.length ? 20_000 : 0)) {
          s.remove(s.require(record.id));
          if (entry.action === "kept") entry.action = "removed";
        } else {
          entry.action = "kept";
          entry.code = "LEASE_NOT_GONE";
        }
      });
    }
    const problem = entries.find((e) => e.action === "skipped" || e.action === "kept");
    if (problem) fail(problem.code as LeaseFailure["code"], `lease recover could not clear every orphan named ${name}`, { records: entries, recover: problem.code === "LEASE_NOT_GONE" });
    return { avd: name, recovered: true, records: entries };
  }

  // --- status and maintenance -----------------------------------------------

  async status() {
    const { phones, unidentified } = await this.phones.status();
    return this.section(async (s, avds) => {
      const byPath = new Map<string, AvdInfo[]>();
      for (const avd of avds) byPath.set(avd.path, [...(byPath.get(avd.path) ?? []), avd]);
      const holderOf = (stored: StoredRecord) => {
        const r = stored.record;
        return {
          lease: r.id, kind: r.kind, recordState: r.state,
          owner: r.kind === "lease" ? r.owner : null, purpose: r.kind === "lease" ? r.purpose : null,
          expiresAt: r.kind === "lease" ? r.expiresAt : null,
          expiresInSeconds: r.kind === "lease" ? Math.floor((Date.parse(r.expiresAt) - this.host.now()) / 1000) : null,
          staleReason: s.staleReason(r), note: r.note, heldAs: r.avd,
        };
      };
      const rows = [];
      for (const avd of avds) {
        const { records, corrupt } = s.of(avd.path);
        const stored = records[0];
        const r = stored?.record;
        const listed = await s.see.listedFor(avd.path);
        let state: string;
        if (records.length + corrupt.length > 1 || corrupt.length) state = "corrupt";
        else if (r?.state === "stopping") state = "stopping";
        else if (r?.kind === "lease") state = s.staleReason(r) ? "stale" : "leased";
        else if (r?.kind === "idle" && (await s.processMatches(r))) state = "idle";
        else if (r?.kind === "ordinary" || r?.kind === "sdk") state = "reserved";
        else state = (await s.see.isRunning(avd.path, s.records)) ? "unleased-running" : "free";
        // A record's serial stands in only while the record describes the device (booting,
        // offline, stopping) and ADB lists no other emulator there.
        const describes = r && "serial" in r && state !== "free" && state !== "unleased-running";
        const reserved = describes && !(await s.see.adb()).some((entry) => entry.serial === r.serial) ? r.serial : null;
        rows.push({
          name: avd.name, aliases: (byPath.get(avd.path) ?? []).filter((a) => a.name !== avd.name).map((a) => a.name),
          api: avd.api, form: avd.form, playStore: avd.playStore,
          serial: listed[0]?.serial ?? reserved,
          state, holder: stored ? holderOf(stored) : null, recordFiles: [...records.map((x) => x.file), ...corrupt.map((c) => c.file)],
        });
      }
      const known = new Set(avds.map((a) => a.path));
      // An orphan's path is no current AVD's directory and its filed name resolves to no AVD.
      const names = new Set(avds.map((a) => nameKey(a.name)));
      const orphans = s.fleet.records.filter((r) => !known.has(r.record.path) && !names.has(nameKey(r.name))).map((r) => ({ holder: holderOf(r) as ReturnType<typeof holderOf> | null, recordFiles: [r.file] }));
      for (const c of s.fleet.corrupt) if (!names.has(nameKey(c.name))) orphans.push({ holder: null, recordFiles: [c.file] });
      return { root: this.deps.store.root, endpoint: this.host.endpoint.key, maintenance: this.deps.store.maintenance(), avds: rows, orphans, phones, unidentified };
    }, { exempt: true });
  }

  async maintenance(action: "on" | "off" | "status", requireEmpty = false) {
    return this.section(async (s) => {
      if (action === "on") {
        const files = [...s.fleet.records.map((r) => r.file), ...s.fleet.corrupt.map((c) => c.file), ...this.phones.inUse()];
        if (requireEmpty && files.length) fail("LEASE_NOT_EMPTY", "Lease records exist", { files });
        this.deps.store.setMaintenance(true);
      } else if (action === "off") this.deps.store.setMaintenance(false);
      return { maintenance: this.deps.store.maintenance() };
    }, { exempt: true });
  }

  // --- guarded ordinary start -------------------------------------------------

  async startOrdinary(request: { name: string; mode?: keyof typeof ORDINARY_MODE_OPTIONS; headless?: boolean; options?: string[]; bootTimeoutSeconds?: number; lease?: string }) {
    if (request.mode !== undefined && !Object.hasOwn(ORDINARY_MODE_OPTIONS, request.mode)) fail("INVALID_ARGUMENT", `Unknown start mode ${request.mode}; use cold, quick or wipe`);
    validateCallerOptions(request.options ?? []);
    if (request.lease !== undefined) return this.startLeased({ ...request, lease: request.lease });
    const timeoutMs = (request.bootTimeoutSeconds ?? 180) * 1000;
    const deadline = this.host.now() + timeoutMs;
    const claim = await this.section(async (s, avds) => {
      const avd = findAvd(avds, request.name);
      if (!avd) fail("EMULATOR_NOT_FOUND", `No AVD named ${request.name}`, { name: request.name });
      await this.reconcile(s, avd.path);
      this.conflictCheck(s, avd.path);
      const stored = s.of(avd.path).records[0];
      const record = stored?.record;
      let replaced: StoredRecord | undefined;
      if (record?.kind === "lease") fail("LEASE_HELD", `${avd.name} is leased`, { avd: record.avd, holder: this.holder(s, record) });
      if (record?.kind === "idle") {
        if (await s.inRecordedSession(record)) {
          s.remove(stored);
          return { existing: record.serial, path: avd.path, process: record.session.process };
        }
        replaced = stored;
      } else if (record) fail("LEASE_RESERVED", `${avd.name} is reserved`, { avd: avd.name, record: record.id });
      const listed = await s.see.listedFor(avd.path);
      if (listed.length) {
        const { identity } = await s.see.emulatorProcess(listed[0].serial, avd.path, s.records);
        // Unleased use from here on: an idle record from an earlier boot must not outlive it.
        if (replaced) s.remove(replaced);
        return { existing: listed[0].serial, path: avd.path, process: identity };
      }
      if (await s.see.isRunning(avd.path, s.records)) fail("EMULATOR_ALREADY_RUNNING", `${avd.name} is starting or stopping; retry`);
      const port = await s.allocatePort(null, new Set(replaced ? [replaced.record.id] : []));
      const options = managedOptions(ORDINARY_MODE_OPTIONS[request.mode ?? "cold"], { window: !request.headless, audio: !request.headless }, request.options ?? []);
      const launch = await this.intentLaunch(s, avd.name, request.mode ?? "cold", options);
      const now = this.host.now();
      const ordinary: LeaseFileRecord = {
        schema: 2, kind: "ordinary", id: `res-${this.host.randomHex()}`, avd: avd.name, path: avd.path, state: "booting",
        endpoint: this.host.endpoint.key, serial: `emulator-${port}`, port, note: null, createdAt: iso(now), updatedAt: iso(now),
        session: null, launch, deadline: iso(now + timeoutMs + 60_000), replaces: replaced?.record.id ?? null,
      };
      s.replace(replaced, ordinary);
      await this.runLaunch(s, ordinary.id, avd.name, port, { createdHere: true });
      const launched = (s.require(ordinary.id).record as { launch: Launch }).launch;
      return { id: ordinary.id, launch: launched, serial: ordinary.serial, path: avd.path };
    });
    if ("existing" in claim) {
      const serial = claim.existing as string;
      // Only the process this start found counts, not another one on the same serial.
      await this.awaitBooted({ name: request.name, path: claim.path, serial }, deadline, async (s) => {
        if (!(await s.see.listedFor(claim.path)).some((entry) => entry.serial === serial)) return false;
        return sameIdentity((await s.see.emulatorProcess(serial, claim.path, s.records)).identity, claim.process!);
      });
      return { avdName: request.name, serial, booted: true, started: false, handle: null };
    }
    // If another section removed the reservation (R1 found the launch registered), the
    // continuation below decides by the launch handle's identity.
    const outcome = await this.awaitBoot(claim.id!, claim.launch!, claim.serial!, claim.path!, timeoutMs, false).catch((error) => {
      if (isFailure(error) && error.code === "LEASE_NOT_FOUND") return "booted" as const;
      throw error;
    });
    const registered = outcome === "booted";
    const failed = (what: string, details: { recover?: boolean } = {}) => fail("EMULATOR_START_FAILED", `${request.name}${what}`,
      { avd: request.name, log: claim.launch!.log, ...(outcome === "exited" ? { exited: true } : {}), ...(details.recover ? details : {}) });
    const unregistered = outcome === "exited" ? "'s emulator exited before it registered" : " did not register in time";
    const handle = { avd: request.name, path: claim.path!, serial: claim.serial!, launch: { pid: claim.launch!.pid!, startSec: claim.launch!.startSec!, startUsec: claim.launch!.startUsec!, pgid: claim.launch!.pgid! } };
    await this.section(async (s) => {
      const stored = s.find(claim.id!);
      const record = stored?.record as Extract<LeaseFileRecord, { kind: "ordinary" }> | undefined;
      if (record && record.launch?.id === claim.launch!.id) {
        if (registered && record.state === "booting") { s.remove(stored!); return; }
        if (record.state === "stopping") {
          if (await s.finishStopping(stored!)) s.remove(s.require(record.id));
          failed(" was stopped while starting", { recover: !!s.find(record.id) });
        }
        if (record.state !== "booting") failed(" did not register", { recover: true });
        let state: DeviceState | "cannot-tell";
        try {
          state = await s.deviceState(record);
        } catch (error) {
          if (!isFailure(error)) throw error;
          state = "cannot-tell";
        }
        if (state === "own-registered") {
          if (!(await s.stop(stored!, state))) failed(" did not register and is not confirmed gone", { recover: true });
          s.remove(s.require(record.id));
          failed(unregistered);
        }
        if (state === "foreign" || (state === "absent" && (await s.gone(record)))) {
          s.remove(s.require(record.id));
          failed(unregistered);
        }
        s.write(withState(record as LeaseFileRecord, "failed"));
        failed(unregistered, { recover: true });
      }
      if (!registered || !(await this.handleRegistered(s, handle))) failed(outcome === "exited" ? unregistered : "'s start was superseded");
    }, { exempt: true });
    await this.awaitBooted({ name: request.name, path: handle.path, serial: handle.serial }, deadline, (s) => this.handleRegistered(s, handle), claim.launch!);
    return { avdName: request.name, serial: claim.serial!, booted: true, started: true, handle };
  }

  /**
   * Waits, unlocked, for an ordinary start's emulator to finish booting, then decides in a
   * section whether the caller may have it. Its start holds no record by now, so another
   * operation may have leased, stopped or replaced it meanwhile: any record of the
   * directory belongs to someone else, and a serial-only check could report a
   * replacement's boot. An idle record of a lease that came and went is removed, as when a
   * start finds one: the emulator is in unleased use from here.
   */
  private async awaitBooted({ name, path, serial }: { name: string; path: string; serial: string }, deadline: number, stillOurs: (s: Section) => Promise<boolean>, launch?: Launch): Promise<void> {
    const exited = launch && this.exitWatch(launch, path);
    const log = launch && { log: launch.log };
    for (;;) {
      try {
        const prop = await this.host.shell(serial, "getprop sys.boot_completed");
        if (prop.exitCode === 0 && prop.stdout.trim() === "1") break;
      } catch {
        // Not up yet.
      }
      if (exited && await exited()) fail("EMULATOR_START_FAILED", `${name}'s emulator exited before it finished booting`, { avd: name, ...log, exited: true });
      if (this.host.now() >= deadline) fail("EMULATOR_BOOT_TIMEOUT", `Timed out waiting for emulator ${serial} to finish booting`, { serial, ...log });
      await this.host.sleep(3_000);
    }
    await this.section(async (s) => {
      s.see.refresh();
      this.conflictCheck(s, path);
      const stored = s.of(path).records[0];
      const record = stored?.record;
      if (record?.kind === "lease") fail("LEASE_HELD", `${name} was leased while this start waited`, { avd: record.avd, holder: this.holder(s, record) });
      if (record && record.kind !== "idle") fail("LEASE_RESERVED", `${name} was reserved while this start waited`, { avd: name, record: record.id });
      if (!(await stillOurs(s))) fail("EMULATOR_START_FAILED", `${serial} no longer runs the emulator this start selected`, { serial });
      if (record?.kind === "idle" && (await s.inRecordedSession(record))) s.remove(stored);
    }, { exempt: true });
  }

  private async handleRegistered(s: Section, handle: { path: string; serial: string; launch: ProcessIdentity & { pgid: number } }): Promise<boolean> {
    s.see.refresh();
    if (!(await s.see.matches(handle.launch)) && (await s.see.groupMembers(handle.launch.pgid)).length === 0) return false;
    try {
      const process = await s.see.emulatorProcess(handle.serial, handle.path, s.records);
      return (await s.see.ofLaunch(handle.launch, process)) !== null;
    } catch {
      return false;
    }
  }

  private async startLeased(request: { name: string; mode?: string; lease: string; bootTimeoutSeconds?: number; options?: string[] }) {
    if (request.mode !== undefined) fail("LEASE_OPTION_REFUSED", "--mode cannot be combined with --lease; leased restarts use lease options; omit --mode");
    const options = managedOptions(LEASE_START_OPTIONS, { window: false, audio: false }, request.options ?? []);
    // One section decides and launches, so another start of this lease cannot come between.
    const claim = await this.section(async (s, avds) => {
      const { record } = this.leaseOf(s, request.lease);
      if (Date.parse(record.expiresAt) <= this.host.now()) fail("LEASE_EXPIRED", `Lease ${record.id} expired; renew it`, { lease: record.id, serial: record.serial });
      this.endpointCheck(record);
      await this.reconcile(s, record.path);
      this.conflictCheck(s, record.path);
      const avd = findAvd(avds, request.name);
      if (!avd || avd.path !== record.path) fail("LEASE_WRONG_DEVICE", `Lease ${record.id} holds ${record.avd}, not ${request.name}`, { lease: record.id, avd: record.avd });
      const state = await this.ownState(s, record);
      if (state === "ours" && record.state === "ready") return { existing: record.serial };
      // A boot under way, by another start of this lease, is not a launch that failed to register.
      if (state === "ours" || state === "own-registered" || (state === "own-unregistered" && record.state === "booting")) {
        fail("LEASE_NOT_READY", `Lease ${record.id} is ${record.state}`, { lease: record.id, state: record.state });
      }
      return this.claimRestart(s, record.id, options);
    });
    if ("existing" in claim) return { avdName: request.name, serial: claim.existing, booted: true, started: false, handle: null };
    const restarted = await this.completeRestart(claim, request.bootTimeoutSeconds);
    return { avdName: request.name, serial: restarted.serial, booted: true, started: true, handle: null };
  }

  // --- guarded ordinary stop --------------------------------------------------

  async stopOrdinary(request: { serial: string; lease?: string }) {
    if (request.lease !== undefined) {
      const lease = request.lease;
      // One section: the lease must not move to another serial between the check and the stop.
      const released = await this.section(async (s) => {
        const { record } = this.leaseOf(s, lease);
        if (record.serial !== request.serial) fail("LEASE_WRONG_DEVICE", `Lease ${lease} holds ${record.serial}`, { lease, serial: record.serial });
        return this.releaseIn(s, { lease, stop: true });
      }, { exempt: true });
      return { avdName: released.avd, serial: request.serial, stopped: released.stopped };
    }
    return this.section(async (s, avds) => {
      const listed = (await s.see.adb()).find((entry) => entry.serial === request.serial);
      if (!listed) fail("EMULATOR_NOT_RUNNING", `${request.serial} is not running`, { serial: request.serial });
      if (listed.path === null) this.refuseUnknownAvd(listed);
      const path = listed.path;
      await this.reconcile(s, path);
      this.conflictCheck(s, path);
      const stored = s.of(path).records[0];
      const record = stored?.record;
      if (record?.kind === "lease") fail("LEASE_HELD", `${record.avd} is leased`, { avd: record.avd, holder: this.holder(s, record) });
      if (record && record.kind !== "idle") fail("LEASE_RESERVED", `${record.avd} is reserved`, { avd: record.avd, record: record.id });
      // Identify the serving process without a guest read; refuse before writing if we cannot.
      const process = await s.see.emulatorProcess(request.serial, path, s.records);
      let bootId: string | null = null;
      try { bootId = await s.see.bootId(request.serial); } catch { bootId = null; }
      const session: Session = { bootId, process: process.identity };
      const now = this.host.now();
      const stopping: LeaseFileRecord = {
        // Filed under the AVD's own name, not the console's spelling of it.
        schema: 2, kind: "ordinary", id: `res-${this.host.randomHex()}`, avd: findAvd(avds, listed.name)?.name ?? listed.name, path, state: "stopping",
        endpoint: this.host.endpoint.key, serial: request.serial, port: Number(request.serial.replace("emulator-", "")), note: null,
        createdAt: iso(now), updatedAt: iso(now), session, launch: null, stoppingSince: iso(now), replaces: record?.id ?? null,
      };
      s.replace(stored, stopping);
      await s.kill(request.serial);
      if (!(await s.gone(stopping))) fail("LEASE_NOT_GONE", `${listed.name} is not confirmed gone`, { avd: listed.name, serial: request.serial });
      s.remove(s.require(stopping.id));
      return { avdName: listed.name, serial: request.serial, stopped: true };
    });
  }

  // --- storage and SDK mutations ----------------------------------------------

  /** Runs `edit` on the AVD's directory in a lock section after the storage-edit checks. */
  async storageEdit(name: string, edit: (path: string) => Promise<void>) {
    return this.section(async (s, avds) => {
      const avd = findAvd(avds, name);
      if (!avd) fail("EMULATOR_NOT_FOUND", `No AVD named ${name}`, { name });
      await this.reconcile(s, avd.path);
      this.conflictCheck(s, avd.path);
      const record = s.of(avd.path).records[0]?.record;
      if (record?.kind === "lease") fail("LEASE_HELD", `${name} is leased`, { avd: record.avd, holder: this.holder(s, record) });
      if (record && record.kind !== "idle") fail("LEASE_RESERVED", `${name} is reserved`, { avd: name, record: record.id });
      if (await s.see.isRunning(avd.path, s.records)) fail("EMULATOR_ALREADY_RUNNING", `${name} is running`);
      await edit(avd.path);
    });
  }

  /** Refuses what `sdkMutation` would refuse now, before the caller downloads anything.
   *  Advisory: the mutation repeats every check in its own section. */
  async checkSdkMutation(operation: "create" | "replace" | "delete", name: string, args: string[]): Promise<void> {
    await this.section(async (s, avds) => { await this.sdkChecks(s, avds, operation, name, args); });
  }

  private async sdkChecks(s: Section, avds: AvdInfo[], operation: "create" | "replace" | "delete", name: string, args: string[]) {
    const avd = findAvd(avds, name);
    // A replace of a name that is not an AVD creates it: it gets create's checks.
    const creating = !avd && operation !== "delete";
    // Create and replace write `<avd home>/<name>.avd`, whatever an existing `.ini` says;
    // a path argument would put it where the package cannot check it.
    if (operation !== "delete" && args.some((arg) => arg === "-p" || arg === "--path" || arg.startsWith("--path="))) {
      fail("INVALID_ARGUMENT", "A guarded create places the AVD in the AVD home; a path argument is not supported");
    }
    const home = this.deps.avdHome.replace(/\/+$/, "");
    const ini = `${home}/${name}.ini`;
    const target = this.host.realPath(`${home}/${name}.avd`);
    // APFS is case-insensitive by default: compare directories without regard to case.
    const same = (path: string) => path.toLowerCase() === target.toLowerCase();
    const path = avd?.path ?? (creating ? target : `/nonexistent-avd/${name}`);
    if (avd) {
      await this.reconcile(s, avd.path);
      this.conflictCheck(s, avd.path);
    }
    if (!avd) {
      // No AVD has this name: records filed under it (or naming it) are orphans, which
      // only recover's barrier may clear, and a corrupt one is for the operator.
      const corrupt = s.fleet.corrupt.find((c) => sameName(c.name, name));
      if (corrupt) fail("LEASE_CORRUPT_RECORD", `A corrupt record is filed under ${name}: ${corrupt.reason}`, { file: corrupt.file });
      const orphan = s.fleet.records.find((r) => sameName(r.name, name) || sameName(r.record.avd, name));
      if (orphan?.record.kind === "lease") fail("LEASE_HELD", `${name} is leased`, { avd: orphan.record.avd, holder: this.holder(s, orphan.record) });
      if (orphan) fail("LEASE_RESERVED", `${name} has a record`, { avd: name, record: orphan.record.id, recover: true });
      // An emulator of that name may still run (deleted while running, or another AVD home).
      s.see.refresh();
      if ((await s.see.adb()).some((entry) => sameName(entry.name, name)) || (await s.see.ps()).some((entry) => Observation.avdArgs(entry.args).some((arg) => sameName(arg, name)))) {
        fail("EMULATOR_ALREADY_RUNNING", `${name} is running`);
      }
      // An AVD whose directory is gone or unreadable as one still has its `.ini`, and
      // avdmanager removes it by name.
      if (operation === "delete" && !this.host.pathExists(ini)) fail("EMULATOR_NOT_FOUND", `AVD ${name} does not exist`, { name });
    }
    // A half-removed AVD (only its `.ini`, or only its directory) still has its name taken,
    // as `inspect` reports and as avdmanager would refuse after any download.
    const user = avds.find((a) => same(a.path));
    if (operation === "create" && (avd || (!user && (this.host.pathExists(ini) || this.host.pathExists(target))))) {
      fail("ANDROID_AVD_ALREADY_EXISTS", `AVD ${name} already exists; set replace only to discard its data`, { name });
    }
    if (creating || (operation === "replace" && !same(path))) {
      // The directory avdmanager will write, deleting what is there on a replace, must
      // belong to no other AVD, record or emulator.
      if (user) fail("INVALID_ARGUMENT", `${target} is the directory of ${user.name}`, { avd: user.name, path: target });
      await this.reconcile(s, target);
      this.conflictCheck(s, target);
      if (s.of(target).records.length || s.fleet.records.some((r) => same(r.record.path))) fail("LEASE_RESERVED", `${target} has a record`, { path: target });
      if (await s.see.isRunning(target, s.records)) fail("EMULATOR_ALREADY_RUNNING", `${target} is in use`);
    }
    const stored = avd ? s.of(avd.path).records[0] : undefined;
    const record = stored?.record;
    if (record?.kind === "lease") fail("LEASE_HELD", `${name} is leased`, { avd: record.avd, holder: this.holder(s, record) });
    if (record && record.kind !== "idle") fail("LEASE_RESERVED", `${name} is reserved`, { avd: name, record: record.id });
    if (avd && (await s.see.isRunning(avd.path, s.records))) fail("EMULATOR_ALREADY_RUNNING", `${name} is running`);
    return { creating, path, stored };
  }

  /**
   * A guarded avdmanager create, replace or delete, run as a held command. After a
   * successful create or replace, `configure` edits the resulting AVD directory in the
   * same section, so no start sees the SDK defaults; if it fails after a fresh create,
   * `rollbackArgs` deletes the new AVD as a recorded held command in that section too.
   */
  async sdkMutation(operation: "create" | "replace" | "delete", name: string, program: string, args: string[],
    options: { configure?: (path: string) => Promise<void>; rollbackArgs?: string[] } = {}) {
    return this.section(async (s, avds) => {
      const { creating, path, stored } = await this.sdkChecks(s, avds, operation, name, args);
      const { result, settled } = await this.heldSdkRecorded(s, operation, name, path, stored, program, args);
      // A kept record (survivors in the group, or inconsistent files) is not a finished
      // mutation, whatever the command's exit status: nothing is configured on top of it.
      if (!settled) {
        fail("LEASE_NOT_GONE", `${operation} ${name} finished, but its writer or the AVD files are not confirmed settled; the record is kept`, {
          name, recover: true, exitCode: result.exitCode, groupSurvivors: result.groupSurvivors ?? 0, exitReported: result.exitReported !== false, stderr: result.stderr?.trim() ?? "",
        });
      }
      if (result.ok && result.exitCode === 0 && options.configure) {
        const made = findAvd(await this.host.avds(), name);
        try {
          if (!made) fail("ANDROID_AVD_CREATE_FAILED", `${operation} reported success but ${name} is not an AVD`, { name });
          await options.configure(made.path);
        } catch (error) {
          if (!creating || !made || !options.rollbackArgs) throw error;
          const cleanup = await this.heldSdkRecorded(s, "delete", name, made.path, undefined, program, options.rollbackArgs).then(
            ({ result: r, settled: done }) => ({ attempted: true, succeeded: r.ok && r.exitCode === 0 && done, recover: !done }),
            (cause: unknown) => ({ attempted: true, succeeded: false, recover: true, error: (cause as { message?: string }).message ?? String(cause) }));
          const failure = error as { code?: string; message?: string; details?: Record<string, unknown> };
          throw { code: failure.code ?? "ANDROID_AVD_CREATE_FAILED", message: failure.message ?? `Failed to configure ${name}`, details: { ...(failure.details ?? {}), name, cleanup } };
        }
      }
      return result;
    });
  }

  /**
   * Runs one SDK command under `hold` with its `sdk` record. The record is written once
   * the helper reports real identities, before it is granted permission: nothing runs
   * before then, so a helper that fails to report leaves no record behind. `settled` is
   * true when the record was removed: the writer is gone and the files are consistent.
   */
  private async heldSdkRecorded(s: Section, operation: "create" | "replace" | "delete", name: string, path: string, stored: StoredRecord | undefined, program: string, args: string[]) {
    const now = this.host.now();
    const hostBoot = await s.see.hostBoot();
    let sdk: Extract<LeaseFileRecord, { kind: "sdk" }> | undefined;
    const consistent = async () => (await this.deps.sdkFilesConsistent?.({ operation, name, path })) ?? true;
    const wasConsistent = await consistent();
    const result = await s.lock.heldSdk(program, args, (helper, child, pgid) => {
      sdk = {
        schema: 2, kind: "sdk", id: `res-${this.host.randomHex()}`, avd: name, path, state: "writing", endpoint: this.host.endpoint.key,
        note: null, createdAt: iso(now), updatedAt: iso(now), operation, name, helper, child, pgid, hostBoot,
      };
      s.replace(stored, sdk);
    }, { ANDROID_AVD_HOME: this.deps.avdHome });
    // Reconcile the AVD files: an inconsistent result keeps the record for recover to report.
    // Members left in the group after hold's kills may still write: keep the record for
    // R4 and recover. Otherwise the writer is gone; consistent files remove the record, and
    // so does a failed command on an AVD that was already half removed: it is no worse.
    // A missing exit report (the helper was killed, or a wait failed) proves nothing about the writer.
    if (sdk && !result.groupSurvivors && result.exitReported !== false && ((await consistent()) || (!wasConsistent && !result.timedOut && result.exitCode !== 0))) s.remove(s.require(sdk.id));
    if (result.timedOut) fail("LEASE_COMMAND_TIMEOUT", `${operation} ${name} reached its time limit and was terminated`, { name, recover: !!(sdk && s.find(sdk.id)) });
    return { result, settled: !!sdk && !s.find(sdk.id) };
  }

  // --- pinned targets ---------------------------------------------------------

  async pinTarget(from: { lease: string } | { serial: string } | { handle: { avd: string; path: string; serial: string; launch: ProcessIdentity & { pgid: number } } }) {
    return this.section(async (s, avds) => {
      if ("lease" in from) {
        // The device check and the issue of the target happen in one section.
        await this.reconcile(s, this.leaseOf(s, from.lease).record.path);
        const { record } = await this.verifyHeld(s, avds, { lease: from.lease });
        return { avd: record.avd, path: record.path, serial: record.serial, session: record.session!, authority: { lease: record.id } as { lease: string } | { unleased: true; launch?: ProcessIdentity & { pgid: number } } };
      }
      if ("handle" in from) {
        const { handle } = from;
        await this.reconcile(s, handle.path);
        if (s.of(handle.path).records.length || s.of(handle.path).corrupt.length || this.claimedElsewhere(s, handle.serial, handle.avd) || !(await this.handleRegistered(s, handle))) {
          fail("LEASE_TARGET_CHANGED", "The launch was superseded");
        }
        return { avd: handle.avd, path: handle.path, serial: handle.serial, session: await s.readSession(handle.serial, handle.path), authority: { unleased: true, launch: handle.launch } };
      }
      const listed = (await s.see.adb()).find((entry) => entry.serial === from.serial);
      if (!listed) fail("LEASE_TARGET_CHANGED", `${from.serial} is not listed`);
      if (listed.path === null) this.refuseUnknownAvd(listed);
      await this.reconcile(s, listed.path);
      if (s.of(listed.path).records.length || s.of(listed.path).corrupt.length || this.claimedElsewhere(s, from.serial, listed.name)) fail("LEASE_TARGET_CHANGED", `${listed.name} or ${from.serial} has a record`);
      void avds;
      return { avd: listed.name, path: listed.path, serial: from.serial, session: await s.readSession(from.serial, listed.path), authority: { unleased: true } };
    }, { exempt: true });
  }

  private refuseUnknownAvd({ serial, name }: { serial: string; name: string }): never {
    return fail("EMULATOR_UNKNOWN_AVD", name ? `${serial} runs ${name}, an AVD this host does not define` : `${serial} is not an emulator that runs an AVD`, { serial, name: name || null });
  }

  /** Does any record, of any directory or an orphan, carry this serial or the AVD's name? */
  private claimedElsewhere(s: Section, serial: string, name: string): boolean {
    return s.fleet.records.some((r) => sameName(r.name, name) || sameName(r.record.avd, name) || ("serial" in r.record && r.record.serial === serial))
      || s.fleet.corrupt.some((c) => sameName(c.name, name));
  }

  async writeDeviceSetting(target: Awaited<ReturnType<LeaseEngine["pinTarget"]>>, setting: { namespace: "system" | "secure" | "global"; key: string; value: string }) {
    validateDeviceSetting(setting);
    return this.section(async (s) => {
      const changed = () => fail("LEASE_TARGET_CHANGED", `${target.serial} no longer matches the pinned target`);
      await this.reconcile(s, target.path);
      if ("lease" in target.authority) {
        const stored = s.find(target.authority.lease);
        const r = stored?.record;
        if (!r || r.kind !== "lease" || r.state !== "ready" || Date.parse(r.expiresAt) <= this.host.now()) return changed();
        this.conflictCheck(s, r.path);
        this.endpointCheck(r);
        if (r.path !== target.path || r.serial !== target.serial || !r.session || !sameSession(r.session, target.session)) changed();
      } else {
        if (s.of(target.path).records.length || s.of(target.path).corrupt.length || this.claimedElsewhere(s, target.serial, target.avd)) changed();
        if (target.authority.launch && !(await s.see.matches(target.authority.launch))) changed();
      }
      let same: boolean;
      try {
        same = await s.see.inSession(target.serial, target.path, target.session, s.records);
      } catch (error) {
        if (!isFailure(error)) throw error;
        fail("ADB_QUERY_FAILED", `Could not confirm ${target.serial} before the write; nothing was sent: ${error.message}`, { serial: target.serial });
      }
      if (!same) changed();
      const result = await s.lock.heldShell(target.serial, `settings put ${setting.namespace} ${setting.key} '${setting.value}'`);
      // Without an exit status from the guest (timed out, or the connection was cut) the
      // write may have landed, or may still land after the lock is released.
      if (result.timedOut || result.exitCode === -1) {
        fail("ADB_QUERY_FAILED", `settings put ${result.timedOut ? "timed out" : "was cut off"} on ${target.serial}; the setting is unknown`, { mayHaveApplied: true });
      }
      if (!result.ok) fail("ADB_QUERY_FAILED", `settings put failed on ${target.serial}`, { exitCode: result.exitCode });
      return { serial: target.serial, ...setting };
    });
  }

  // Used by later operations.
  async deviceState(s: Section, stored: StoredRecord): Promise<DeviceState> {
    return s.deviceState(stored.record as Placed);
  }

  identity(info: ProcessIdentity): ProcessIdentity {
    return { pid: info.pid, startSec: info.startSec, startUsec: info.startUsec };
  }

  conflict(s: Section, path: string): void {
    this.conflictCheck(s, path);
  }

  endpoint(record: LeaseFileRecord): void {
    this.endpointCheck(record);
  }
}
