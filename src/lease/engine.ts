// The lease operations (docs/lease-states.md, "Operations").
import { fail, isFailure, type LeaseFailure } from "./errors.js";
import type { AvdInfo, LeaseHost } from "./host.js";
import { Section, MARKER, iso, type DeviceState, type Placed } from "./core.js";
import type { ContainmentAllowlist } from "./containment.js";
import { sameSession, type Launch, type LeaseFileRecord, type LeaseRecord, type Owner, type Session, type ProcessIdentity } from "./records.js";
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
  sdkFilesConsistent?: (record: Extract<LeaseFileRecord, { kind: "sdk" }>) => Promise<boolean>;
}

export class LeaseEngine {
  constructor(private readonly deps: EngineDeps) {}

  private get host(): LeaseHost { return this.deps.host; }

  /** One lock section. `exempt` operations run during maintenance. */
  async section<T>(body: (s: Section, avds: AvdInfo[]) => Promise<T>, options: { exempt?: boolean } = {}): Promise<T> {
    const avds = await this.host.avds();
    const aliases = (path: string) => avds.filter((avd) => avd.path === path).map((avd) => avd.name);
    return this.host.withLock(async (lock) => {
      const s = new Section(this.host, this.deps.store, lock, aliases, this.deps.containment);
      if (!options.exempt && this.deps.store.maintenance()) fail("LEASE_MAINTENANCE", "Lease maintenance is on");
      return body(s, avds);
    });
  }

  private reconcile(s: Section, path: string): Promise<void> {
    return s.reconcile(path, this.deps.sdkFilesConsistent ?? (async () => true));
  }

  private conflictCheck(s: Section, path: string): void {
    const { records, corrupt } = s.of(path);
    if (records.length + corrupt.length > 1) {
      fail("LEASE_CONFLICTING_RECORDS", "More than one record exists for this AVD's directory; run lease recover", { files: [...records.map((r) => r.file), ...corrupt.map((c) => c.file)] });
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
    if (request.avd !== undefined) return avds.filter((avd) => avd.name === request.avd);
    const special = new Set(["wear", "tv", "auto"]);
    return avds.filter((avd) => (request.api === undefined || avd.api === request.api)
      && (request.form === undefined ? !special.has(avd.form) : avd.form === request.form)
      && (request.playStore === undefined || avd.playStore === request.playStore));
  }

  private async classify(s: Section, avd: AvdInfo, request: AcquireRequest): Promise<Classification> {
    await this.reconcile(s, avd.path);
    const { records, corrupt } = s.of(avd.path);
    if (records.length + corrupt.length > 1) {
      return { kind: "blocked", failure: failure("LEASE_CONFLICTING_RECORDS", `${avd.name} has more than one record`, { files: [...records.map((r) => r.file), ...corrupt.map((c) => c.file)] }) };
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
      if (await s.see.inSession(record.serial, record.path, record.session, s.records) && portOk(record.serial)) return { kind: "handoff", idle: stored };
      replaced = stored;
    } else if (record?.kind === "lease") {
      const stale = s.staleReason(record);
      if (stale === null) return { kind: "held", failure: failure("LEASE_HELD", `${avd.name} is leased`, { lease: record.id, retryable: true }) };
      if (!request.reclaim) return { kind: "held", failure: failure("LEASE_HELD", `${avd.name} has a stale lease (${stale}); use --reclaim`, { lease: record.id, staleReason: stale, retryable: true }) };
      if (record.endpoint !== this.host.endpoint.key) return { kind: "blocked", failure: failure("LEASE_ENDPOINT_MISMATCH", `${avd.name}'s stale lease uses another ADB server`, { recorded: record.endpoint }) };
      if (record.state === "stopping") {
        if (!(await s.finishStopping(stored))) return { kind: "blocked", failure: failure("LEASE_NOT_GONE", `${avd.name}'s stopping emulator is not confirmed gone`, { recover: true }) };
        s.remove(s.find(record.id)!);
        return { kind: "boot" };
      }
      if (await s.see.ownLaunchAlive(record.launch) && !(await s.see.ownLaunchRegistered(record, s.records))) {
        return { kind: "blocked", failure: failure("LEASE_NOT_GONE", `${avd.name}'s stale launch is alive but never registered`, { recover: true }) };
      }
      if (running) {
        if (listed.length === 0) return { kind: "skipped", failure: failure("LEASE_HELD", `${avd.name} is starting or stopping`, { retryable: true }) };
        if (!request.takeRunning) return { kind: "blocked", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} is running; use --take-running`) };
        if (!portOk(listed[0].serial)) return { kind: "blocked", failure: failure("LEASE_PORT_BUSY", `${avd.name} runs on ${listed[0].serial}`, { serial: listed[0].serial }) };
        return { kind: "adopt", serial: listed[0].serial, replaced: stored };
      }
      if (!(await s.gone(record))) return { kind: "blocked", failure: failure("LEASE_NOT_GONE", `${avd.name}'s stale emulator is not confirmed gone`, { recover: true }) };
      return { kind: "boot", replaced: stored };
    } else if (record) {
      return { kind: "reserved", failure: failure("LEASE_RESERVED", `${avd.name} is reserved by an ordinary or SDK operation`, { retryable: true }) };
    }

    // No record (or an idle record being replaced).
    if (running) {
      if (listed.length === 0) return { kind: "skipped", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} is starting or stopping`, { retryable: true }) };
      if (request.avd === undefined) return { kind: "skipped", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} runs unleased`, { retryable: true }) };
      if (!request.takeRunning) return { kind: "blocked", failure: failure("LEASE_RUNNING_UNLEASED", `${avd.name} is running without a lease; use --take-running`) };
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
    const launch = await this.intentLaunch(avd.name, "lease", options);
    const lease = this.newLease(avd, request, `emulator-${port}`, port, launch, c.replaced);
    s.replace(c.replaced, lease);
    await this.runLaunch(s, lease.id, avd.name, port, { createdHere: true });
    return { id: lease.id, launchId: launch.id, adopted: false, reclaimed: c.replaced?.record.kind === "lease" ? c.replaced.record.id : null };
  }

  // --- launching ------------------------------------------------------------

  async intentLaunch(avd: string, mode: string, options: string[]): Promise<Launch> {
    const binaries = this.host.binaries(options);
    const id = this.host.randomHex();
    return {
      id, mode, pid: null, pgid: null, startSec: null, startUsec: null, hostBoot: await this.host.hostBoot(),
      launcher: { path: binaries.launcher, sha256: await this.host.sha256(binaries.launcher) },
      qemu: { path: binaries.qemu, sha256: await this.host.sha256(binaries.qemu) },
      options, log: this.host.logPath(avd, id), phase: "intent", registered: false,
    };
  }

  /** Steps 2–4 of Launch, for a record already written with phase intent. */
  async runLaunch(s: Section, id: string, avd: string, port: number, opts: { createdHere: boolean }): Promise<void> {
    const update = (change: (launch: Launch) => void) => {
      const stored = s.find(id)!;
      const record = structuredClone(stored.record) as LeaseFileRecord & { launch: Launch };
      change(record.launch);
      s.write(record);
    };
    const launch = (s.find(id)!.record as { launch: Launch }).launch;
    const outcome = await s.lock.launch(
      { program: launch.launcher.path, args: ["-avd", avd, "-port", String(port), ...launch.options], env: { ANDROID_ADB_SERVER_PORT: String(this.host.endpoint.port) }, log: launch.log },
      {
        identified: (identity) => update((l) => { l.pid = identity.pid; l.pgid = identity.pgid; l.startSec = identity.startSec; l.startUsec = identity.startUsec; l.phase = "identified"; }),
        granted: () => update((l) => { l.phase = "granted"; }),
      },
    );
    if (outcome.kind === "exec-failed") {
      update((l) => { l.phase = "exec-failed"; });
      const stored = s.find(id)!;
      if (opts.createdHere) s.remove(stored);
      else s.write({ ...(stored.record as LeaseRecord), state: "failed", note: "launch failed to exec" } as LeaseFileRecord);
      fail("EMULATOR_START_FAILED", `The emulator failed to start (errno ${outcome.errno})`, { errno: outcome.errno });
    }
    update((l) => { l.phase = "possibly-launched"; });
  }

  /** Registration and boot wait, unlocked. Returns true when booted (or registered, for ordinary starts). */
  async awaitBoot(id: string, launchId: string | null, serial: string, path: string, timeoutMs: number, untilBooted: boolean): Promise<boolean> {
    const end = this.host.now() + timeoutMs;
    let registered = launchId === null;
    for (;;) {
      try {
        const devices = await this.host.adbDevices();
        const device = devices.find((d) => d.serial === serial && d.state === "device");
        if (device && (await this.host.resolveAvd(await this.host.avdName(serial))) === path) {
          if (!registered) registered = await this.markRegistered(id, launchId!);
          if (registered && !untilBooted) return true;
          if (registered) {
            const prop = await this.host.shell(serial, "getprop sys.boot_completed");
            if (prop.exitCode === 0 && prop.stdout.trim() === "1") return true;
          }
        }
      } catch {
        // Not up yet.
      }
      if (this.host.now() >= end) return false;
      await this.host.sleep(3_000);
    }
  }

  private async markRegistered(id: string, launchId: string): Promise<boolean> {
    return this.section(async (s) => {
      const stored = s.find(id);
      const record = stored?.record as (Placed & { launch: Launch | null }) | undefined;
      if (!record || record.launch?.id !== launchId) fail("LEASE_NOT_FOUND", "The record was replaced during the boot", { record: id });
      if (record.launch.registered) return true;
      if (!(await s.see.ownLaunchRegistered(record, s.records))) return false;
      const process = await s.see.emulatorProcess(record.serial, record.path, s.records);
      const info = await s.see.info(process.pid);
      if (info === null || info === "uninspectable" || info.path !== record.launch.qemu.path) return false;
      const next = structuredClone(record);
      next.launch!.registered = true;
      s.write(next);
      return true;
    }, { exempt: true });
  }

  private async complete(claim: { id: string; launchId: string | null; adopted: boolean; reclaimed: string | null }, request: AcquireRequest): Promise<AcquireResult> {
    const timeoutMs = (request.bootTimeoutSeconds ?? 180) * 1000;
    const record = await this.section(async (s) => s.find(claim.id)!.record as LeaseRecord, { exempt: true });
    if (claim.launchId !== null) {
      const booted = await this.awaitBoot(claim.id, claim.launchId, record.serial, record.path, timeoutMs, true);
      if (!booted) await this.bootTimeout(claim.id, claim.launchId, false);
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
      if (record.state !== "booting") fail("LEASE_NOT_READY", `Lease ${id} is ${record.state}; leaving it alone`, { lease: id, state: record.state });
      const expected = record.expected;
      const giveUp = async (code: "LEASE_BOOT_UNCONFIRMED" | "LEASE_MARKER_FAILED", message: string): Promise<never> => {
        if (expected) {
          const current = s.find(id)!;
          let still = false;
          try { still = await s.see.inSession(record.serial, record.path, expected, s.records); } catch { still = false; }
          if (still) {
            const idle: LeaseFileRecord = { schema: 2, kind: "idle", id: `idle-${this.host.randomHex()}`, avd: record.avd, path: record.path, state: "idle", endpoint: record.endpoint, serial: record.serial, port: record.port, note: `handoff to ${id} failed`, createdAt: iso(this.host.now()), updatedAt: iso(this.host.now()), session: expected, releasedBy: id };
            s.write(idle);
            if (idle.avd === record.avd) { /* same file: the idle record replaced the lease */ } else s.remove(current);
          } else {
            s.write({ ...record, state: "failed", session: null, note: message } as unknown as LeaseFileRecord);
          }
          fail("LEASE_HANDOFF_FAILED", `${record.avd} could not be handed over: ${message}`, { lease: id });
        }
        const { expected: _e, ...rest } = record;
        void _e;
        s.write({ ...rest, state: "failed", session: null, note: message } as LeaseFileRecord);
        fail(code, `${message}; lease ${id} marked failed`, { lease: id });
      };
      let session: Session;
      try {
        const listed = await s.see.listedFor(record.path);
        if (!listed.some((entry) => entry.serial === record.serial)) return giveUp("LEASE_BOOT_UNCONFIRMED", `${record.serial} does not run ${record.avd}`);
        const before = await s.see.bootId(record.serial);
        const write = await this.host.shell(record.serial, `echo ${id} > ${MARKER} && cat ${MARKER}`);
        if (write.exitCode !== 0 || write.stdout.trim() !== id) return giveUp("LEASE_MARKER_FAILED", `Could not write the lease marker on ${record.serial}`);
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

  /** Boot timeout (continuation section). Always throws. */
  async bootTimeout(id: string, launchId: string, restarted: boolean): Promise<never> {
    return this.section(async (s) => {
      const stored = s.find(id);
      const record = stored?.record as LeaseRecord | undefined;
      if (!record || record.launch?.id !== launchId) fail("LEASE_NOT_FOUND", `Lease ${id} was replaced during the boot`, { lease: id });
      const timeout = (details: Record<string, unknown> = {}) => fail("EMULATOR_BOOT_TIMEOUT", `${record.avd} did not boot in time`, { lease: id, ...details });
      if (record.state === "stopping") {
        if (await s.finishStopping(stored!)) s.remove(s.find(id)!);
        return timeout();
      }
      if (record.state !== "booting") return timeout();
      const finishWithoutDevice = () => {
        const current = s.find(id)!;
        if (restarted) s.write({ ...(current.record as LeaseRecord), state: "failed", session: null, note: "boot timed out" } as unknown as LeaseFileRecord);
        else s.remove(current);
      };
      const state = await s.deviceState(record);
      if (state === "own-registered") {
        if (!(await s.stop(stored!, state))) fail("LEASE_NOT_GONE", `${record.avd} did not boot in time and is not confirmed gone`, { lease: id, recover: true });
        finishWithoutDevice();
        return timeout();
      }
      if (state === "foreign" || (state === "absent" && (await s.gone(record)))) {
        finishWithoutDevice();
        return timeout();
      }
      const { expected: _e, ...rest } = record;
      void _e;
      s.write({ ...rest, state: "failed", session: null, note: "boot timed out" } as LeaseFileRecord);
      return timeout({ recover: true });
    }, { exempt: true });
  }

  private leaseOf(s: Section, id: string): StoredRecord & { record: LeaseRecord } {
    const stored = s.find(id);
    if (!stored || stored.record.kind !== "lease") fail("LEASE_NOT_FOUND", `No lease ${id}`, { lease: id });
    return stored as StoredRecord & { record: LeaseRecord };
  }

  private expiry(record: LeaseRecord) {
    return { expiresAt: record.expiresAt, expiresInSeconds: Math.floor((Date.parse(record.expiresAt) - this.host.now()) / 1000) };
  }

  // --- check ----------------------------------------------------------------

  async check(request: { lease: string; serial?: string; avds?: string[] }) {
    return this.section(async (s, avds) => {
      const { record } = this.leaseOf(s, request.lease);
      this.conflictCheck(s, record.path);
      this.endpointCheck(record);
      if (record.state !== "ready") fail("LEASE_NOT_READY", `Lease ${record.id} is ${record.state}`, { lease: record.id, state: record.state });
      if (request.avds?.length && !request.avds.some((name) => name === record.avd || avds.some((avd) => avd.name === name && avd.path === record.path))) {
        fail("LEASE_WRONG_DEVICE", `Lease ${record.id} holds ${record.avd}`, { lease: record.id, avd: record.avd });
      }
      if (request.serial !== undefined && request.serial !== record.serial) fail("LEASE_WRONG_DEVICE", `Lease ${record.id} holds ${record.serial}`, { lease: record.id, serial: record.serial });
      const listed = await s.see.listedFor(record.path);
      if (!listed.some((entry) => entry.serial === record.serial)) fail("LEASE_WRONG_DEVICE", `${record.serial} does not run ${record.avd}`, { lease: record.id });
      const process = await s.see.emulatorProcess(record.serial, record.path, s.records);
      if (process.identity.pid !== record.session.process.pid || process.identity.startSec !== record.session.process.startSec || process.identity.startUsec !== record.session.process.startUsec) {
        fail("LEASE_WRONG_DEVICE", `${record.serial} is served by another emulator process`, { lease: record.id });
      }
      const marker = await this.host.shell(record.serial, `cat ${MARKER} 2>/dev/null`);
      if (marker.stdout.trim() !== record.id) fail("LEASE_MARKER_MISMATCH", `The marker on ${record.serial} names another lease`, { lease: record.id });
      let bootId: string;
      try { bootId = await s.see.bootId(record.serial); } catch (error) { fail("LEASE_BOOT_UNCONFIRMED", (error as LeaseFailure).message, { lease: record.id }); }
      if (bootId !== record.session.bootId) fail("LEASE_REBOOTED", `${record.serial} booted again since lease ${record.id} took it`, { lease: record.id });
      if (Date.parse(record.expiresAt) <= this.host.now()) fail("LEASE_EXPIRED", `Lease ${record.id} expired; renew it`, { lease: record.id, serial: record.serial });
      return { lease: record.id, avd: record.avd, serial: record.serial, ...this.expiry(record) };
    }, { exempt: true });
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
    return this.section(async (s) => {
      let stored: StoredRecord = this.leaseOf(s, request.lease);
      const record = stored.record as LeaseRecord;
      this.endpointCheck(record);
      await this.reconcile(s, record.path);
      this.conflictCheck(s, record.path);
      stored = s.find(record.id)!;
      const done = (stopped: boolean) => ({ released: record.id, avd: record.avd, stopped });
      const notGone = (current: StoredRecord) => {
        const latest = s.find(current.record.id);
        if (latest && latest.record.state !== "stopping") s.write({ ...(latest.record as LeaseRecord), state: "failed", note: "not confirmed gone" } as LeaseFileRecord);
        fail("LEASE_NOT_GONE", `${record.avd} is not confirmed gone; the lease is kept`, { lease: record.id, recover: true });
      };
      if (record.state === "stopping") {
        if (!(await s.finishStopping(stored))) notGone(stored);
        s.remove(s.find(record.id)!);
        return done(true);
      }
      let state: DeviceState;
      if (request.stop) ({ stored, state } = await this.stopClassify(s, stored));
      else state = await s.deviceState(record);
      if (stored.record.state === "stopping" && state !== "ours") {
        // Marked by stopClassify: finish through F.
        if (!(await s.finishStopping(stored))) notGone(stored);
        s.remove(s.find(record.id)!);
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
          s.remove(s.find(record.id)!);
          return done(true);
        case "own-unregistered":
          s.write({ ...record, state: "failed", note: "launch never registered" } as LeaseFileRecord);
          return fail("LEASE_NOT_GONE", `${record.avd}'s launch never registered; run lease recover`, { lease: record.id, recover: true });
        case "foreign":
          s.remove(stored);
          return done(false);
        case "absent":
          if (!(await s.gone(record))) notGone(stored);
          s.remove(s.find(record.id)!);
          return done(false);
      }
    }, { exempt: true });
  }

  // --- restart --------------------------------------------------------------

  async restart(request: { lease: string; window?: boolean; audio?: boolean; bootTimeoutSeconds?: number; options?: string[] }) {
    const claim = await this.section(async (s) => {
      let stored: StoredRecord = this.leaseOf(s, request.lease);
      const record = stored.record as LeaseRecord;
      if (Date.parse(record.expiresAt) <= this.host.now()) fail("LEASE_EXPIRED", `Lease ${record.id} expired; renew it`, { lease: record.id, serial: record.serial });
      this.endpointCheck(record);
      await this.reconcile(s, record.path);
      this.conflictCheck(s, record.path);
      stored = s.find(record.id)!;
      const notGone = () => fail("LEASE_NOT_GONE", `${record.avd} is not confirmed gone; the lease is kept`, { lease: record.id, recover: true });
      if (record.state === "stopping") {
        if (!(await s.finishStopping(stored))) notGone();
      } else {
        const classified = await this.stopClassify(s, stored);
        stored = classified.stored;
        const state = classified.state;
        if (stored.record.state === "stopping") {
          // Marked because the session could not be read: finish through F.
          if (state === "own-unregistered") fail("LEASE_NOT_GONE", `${record.avd}'s launch never registered; run lease recover`, { lease: record.id, recover: true });
          if (!(await s.finishStopping(stored))) notGone();
        } else if (state === "ours" || state === "own-registered") {
          if (!(await s.stop(stored, state))) notGone();
        } else if (state === "own-unregistered") {
          fail("LEASE_NOT_GONE", `${record.avd}'s launch never registered; run lease recover`, { lease: record.id, recover: true });
        } else if (state === "foreign") {
          fail("LEASE_WRONG_DEVICE", `${record.avd} now runs another emulator; leaving it alone`, { lease: record.id });
        } else if (!(await s.gone(record))) notGone();
      }
      const current = s.find(record.id)!.record as LeaseRecord;
      const exclude = new Set([record.id]);
      let port = current.port;
      if (!(await s.portAvailable(port, exclude))) {
        if (current.pinned) fail("LEASE_PORT_BUSY", `Pinned port ${port} is not free; the lease is kept`, { lease: record.id, port });
        port = await s.allocatePort(null, exclude);
      }
      const options = managedOptions(LEASE_START_OPTIONS, { window: !!request.window, audio: !!request.audio }, request.options ?? []);
      const launch = await this.intentLaunch(current.avd, "lease", options);
      const { stoppingSince: _st, expected: _ex, ...rest } = current as LeaseRecord & { stoppingSince?: string; expected?: Session | null };
      void _st; void _ex;
      s.write({ ...rest, state: "booting", serial: `emulator-${port}`, port, session: null, expected: null, note: null, replaces: null, launch } as LeaseFileRecord);
      try {
        await this.runLaunch(s, record.id, current.avd, port, { createdHere: false });
      } catch (error) {
        throw error;
      }
      return { id: record.id, launchId: launch.id, serial: `emulator-${port}`, path: current.path };
    });
    const booted = await this.awaitBoot(claim.id, claim.launchId, claim.serial, claim.path, (request.bootTimeoutSeconds ?? 180) * 1000, true);
    if (!booted) await this.bootTimeout(claim.id, claim.launchId, true);
    const ready = await this.finalize(claim.id, claim.launchId);
    return { lease: ready.id, avd: ready.avd, serial: ready.serial, ...this.expiry(ready), launch: ready.launch ? { id: ready.launch.id, pid: ready.launch.pid, log: ready.launch.log } : null };
  }

  // --- recover --------------------------------------------------------------

  async recover(request: { avd: string }) {
    type Entry = { kind: string; id: string; file: string; action: "stopped" | "discarded" | "removed" | "skipped" | "kept"; code: string | null; signaled: string[]; inconsistent: string | null; groupMembers: number[] };
    return this.section(async (s, avds) => {
      const avd = avds.find((a) => a.name === request.avd);
      const path = avd?.path ?? s.fleet.records.find((r) => r.name === request.avd)?.record.path;
      if (!path) fail("LEASE_NOT_FOUND", `No AVD or record named ${request.avd}`);
      await this.reconcile(s, path);
      const { records, corrupt } = s.of(path);
      if (records.length + corrupt.length === 0) fail("LEASE_NOT_FOUND", `${request.avd} has no records`);
      const entries: Entry[] = corrupt.map((c) => ({ kind: "corrupt", id: c.name, file: c.file, action: "skipped", code: "LEASE_CORRUPT_RECORD", signaled: [], inconsistent: null, groupMembers: [] }));
      for (const original of records) {
        const entry: Entry = { kind: original.record.kind, id: original.record.id, file: original.file, action: "kept", code: null, signaled: [], inconsistent: null, groupMembers: [] };
        entries.push(entry);
        const record = original.record;
        if (record.kind === "lease" && s.staleReason(record) === null) { entry.action = "skipped"; entry.code = "LEASE_HELD"; continue; }
        if (record.kind === "ordinary" && record.state === "booting" && Date.parse(record.deadline) > this.host.now()) { entry.action = "skipped"; entry.code = "LEASE_RESERVED"; continue; }
        if (record.kind === "sdk") {
          if (!(await s.sdkWriterGone(record))) { entry.action = "skipped"; entry.code = "LEASE_NOT_GONE"; continue; }
          entry.inconsistent = `${record.operation} of ${record.name} left inconsistent AVD files`;
          s.remove(original);
          entry.action = "removed";
          continue;
        }
        let state: DeviceState;
        try {
          state = await s.deviceState(record as Placed);
        } catch (error) {
          if (!isFailure(error, "LEASE_BOOT_UNCONFIRMED")) throw error;
          state = "foreign";
          const marked = s.markStopping(original);
          state = await s.deviceState(marked.record as Placed);
        }
        if (state === "foreign" && s.find(record.id)?.record.state !== "stopping" && record.state !== "stopping") {
          s.remove(s.find(record.id)!);
          entry.action = "discarded";
          continue;
        }
        let stored = s.find(record.id) ?? s.of(path).records.find((r) => r.record.kind === "ordinary" && r.record.state === "stopping" && (r.record as Placed).serial === (record as Placed).serial)!;
        stored = s.markStopping(stored);
        entry.id = stored.record.id;
        entry.kind = stored.record.kind;
        const current = stored.record as Placed;
        const launch = "launch" in current ? (current.launch as Launch | null) : null;
        const killable = launch ? state === "ours" || state === "own-registered" : await s.processMatches(current);
        if (killable) {
          await s.kill(current.serial);
          entry.action = "stopped";
        } else if (state === "own-unregistered" && launch) {
          const leader = { pid: launch.pid!, startSec: launch.startSec!, startUsec: launch.startUsec! };
          const verify = async () => (await s.identityMatches(leader)) && (await s.see.groupMembers(launch.pgid!)).length > 0;
          if (await verify()) {
            this.host.signalGroup(launch.pgid!, "SIGTERM");
            entry.signaled.push("SIGTERM");
            if (!(await s.gone(current, 20_000, { containment: true, leaderGone: true })) && (await verify())) {
              this.host.signalGroup(launch.pgid!, "SIGKILL");
              entry.signaled.push("SIGKILL");
            }
            entry.action = "stopped";
          }
        }
        if (await s.gone(current, undefined, { containment: true, leaderGone: true })) {
          if (launch && launch.hostBoot === (await s.see.hostBoot())) entry.groupMembers = await s.see.groupMembers(launch.pgid!);
          s.remove(s.find(current.id)!);
          if (entry.action === "kept") entry.action = "removed";
        } else {
          entry.action = "kept";
          entry.code = "LEASE_NOT_GONE";
        }
      }
      const problem = entries.find((e) => e.action === "skipped" || e.action === "kept");
      if (problem) {
        const remaining = s.of(path).records.length + s.of(path).corrupt.length;
        const code = remaining > 1 ? "LEASE_CONFLICTING_RECORDS" : (problem.code as LeaseFailure["code"]);
        fail(code, `lease recover could not clear every record of ${request.avd}`, { records: entries, files: s.of(path).records.map((r) => r.file), recover: code === "LEASE_NOT_GONE" });
      }
      return { avd: request.avd, recovered: true, records: entries };
    }, { exempt: true });
  }

  // --- status and maintenance -----------------------------------------------

  async status() {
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
        else if (r?.kind === "idle" && (await s.see.inSession(r.serial, r.path, r.session, s.records).catch(() => false))) state = "idle";
        else if (r?.kind === "ordinary" || r?.kind === "sdk") state = "reserved";
        else state = (await s.see.isRunning(avd.path, s.records)) ? "unleased-running" : "free";
        rows.push({
          name: avd.name, aliases: (byPath.get(avd.path) ?? []).filter((a) => a.name !== avd.name).map((a) => a.name),
          api: avd.api, form: avd.form, playStore: avd.playStore,
          serial: (r && "serial" in r ? r.serial : listed[0]?.serial) ?? null,
          state, holder: stored ? holderOf(stored) : null, recordFile: stored?.file ?? corrupt[0]?.file ?? null,
        });
      }
      const known = new Set(avds.map((a) => a.path));
      const orphans = s.fleet.records.filter((r) => !known.has(r.record.path)).map((r) => ({ holder: holderOf(r), recordFile: r.file }));
      return { root: this.deps.store.root, endpoint: this.host.endpoint.key, maintenance: this.deps.store.maintenance(), avds: rows, orphans };
    }, { exempt: true });
  }

  async maintenance(action: "on" | "off" | "status", requireEmpty = false) {
    return this.section(async (s) => {
      if (action === "on") {
        if (requireEmpty && (s.fleet.records.length || s.fleet.corrupt.length)) fail("LEASE_NOT_EMPTY", "Lease records exist", { files: [...s.fleet.records.map((r) => r.file), ...s.fleet.corrupt.map((c) => c.file)] });
        this.deps.store.setMaintenance(true);
      } else if (action === "off") this.deps.store.setMaintenance(false);
      return { maintenance: this.deps.store.maintenance() };
    }, { exempt: true });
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
