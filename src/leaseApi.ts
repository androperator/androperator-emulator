// The public lease API (docs/lease-protocol.md "Library API (0.4.0)"). On macOS on Apple
// silicon every operation runs through the lease engine; elsewhere the guarded
// operations run unleased with the same arguments and option allowlist, and the lease
// commands refuse LEASE_UNSUPPORTED_PLATFORM.
import { spawnEmulator, waitForBootCompletion, waitForEmulatorRegistration } from "./lifecycle.js";
import { listDevices, runAdb } from "./adbClient.js";
import { inspectConfiguredAvd } from "./configuredAvds.js";
import type { RuntimeConfig } from "./runtimeConfig.js";
import { getRunningEmulatorAvdName, resolveRunningEmulatorByName } from "./runningEmulators.js";
import { validateAvdName } from "./validation.js";
import { leaseBackend } from "./lease/backend.js";
import { managedOptions, ORDINARY_MODE_OPTIONS, validateCallerOptions, validateDeviceSetting, type AcquireRequest, type LeaseEngine } from "./lease/engine.js";
import { fail, isFailure, type LeaseFailure } from "./lease/errors.js";
import { connect, defaultOwner, ensureAdbServer, guard, readBootId } from "./lease/guard.js";
import type { PhoneAcquireRequest } from "./lease/phones.js";

export type StartMode = keyof typeof ORDINARY_MODE_OPTIONS;
export type LeaseAcquireRequest = AcquireRequest;
export type PhoneLeaseAcquireRequest = PhoneAcquireRequest;

/** Opaque: pass it back to `pinTarget` unchanged. */
export interface EmulatorHandle { readonly __emulatorHandle: unique symbol }
/** Opaque: pass it to `writeDeviceSetting` unchanged, for every write. */
export interface PinnedTarget { readonly __pinnedTarget: unique symbol }

type EngineHandle = { avd: string; path: string; serial: string; launch: { pid: number; startSec: number; startUsec: number; pgid: number } };
type UnleasedHandle = { unleased: true; avd: string; serial: string };
type EngineTarget = Awaited<ReturnType<LeaseEngine["pinTarget"]>>;
type UnleasedTarget = { unleased: true; avd: string; serial: string; bootId: string };

export interface LeaseSupport {
  supported: boolean;
  /** Null when supported: `platform`, `helper-missing` or `helper-probe-failed`. */
  reason: "platform" | "helper-missing" | "helper-probe-failed" | null;
  root: string | null;
  helper: string | null;
}

/** Whether leases work here. Never starts ADB or creates the lease root. */
export function leaseSupport(_config?: RuntimeConfig): LeaseSupport {
  const backend = leaseBackend();
  let root: string | null = null;
  try { root = backend.root(); } catch { root = null; }
  if (!backend.platformSupported()) return { supported: false, reason: "platform", root, helper: null };
  const probe = backend.probe();
  return { supported: probe.ok, reason: probe.ok ? null : probe.reason, root, helper: backend.helper() };
}

async function leased(config: RuntimeConfig): Promise<LeaseEngine> {
  return (await connect(config, { leaseOnly: true }))!.engine;
}

export async function leaseStatus(config: RuntimeConfig) {
  return (await leased(config)).status();
}

export async function acquireLease(config: RuntimeConfig, request: LeaseAcquireRequest) {
  return (await leased(config)).acquire({ ...request, owner: defaultOwner(request.owner) });
}

/** Leases a phone the caller names; `phone` is its hardware serial or any `adb devices` name. */
export async function acquirePhoneLease(config: RuntimeConfig, request: PhoneLeaseAcquireRequest) {
  return (await leased(config)).phones.acquire({ ...request, owner: defaultOwner(request.owner) });
}

/** Keeps leases off a phone until `unholdPhone`, ending the current one (`ended`) at once. */
export async function holdPhone(config: RuntimeConfig, request: { phone: string; note?: string }) {
  return (await leased(config)).phones.hold(request);
}

export async function unholdPhone(config: RuntimeConfig, request: { phone: string }) {
  return (await leased(config)).phones.unhold(request);
}

/** `check`, `renew` and `release` take the ID of an emulator lease or a phone lease. */
export async function checkLease(config: RuntimeConfig, request: { lease: string; serial?: string; avds?: string[] }) {
  const engine = await leased(config);
  return engine.phones.knows(request.lease) ? engine.phones.check(request) : engine.check(request);
}

export async function renewLease(config: RuntimeConfig, request: { lease: string; ttlSeconds?: number }) {
  const { engine } = guard(config, { leaseOnly: true })!;
  return engine.phones.knows(request.lease) ? engine.phones.renew(request) : engine.renew(request);
}

export async function restartLease(config: RuntimeConfig, request: { lease: string; window?: boolean; audio?: boolean; bootTimeoutSeconds?: number; options?: string[] }) {
  return (await leased(config)).restart(request);
}

export async function releaseLease(config: RuntimeConfig, request: { lease: string; stop?: boolean }) {
  const { engine, endpoint } = guard(config, { leaseOnly: true })!;
  if (engine.phones.knows(request.lease)) return engine.phones.release(request); // needs no ADB
  await ensureAdbServer(config, endpoint);
  return engine.release({ lease: request.lease, stop: request.stop });
}

export async function recoverLease(config: RuntimeConfig, request: { avd: string }) {
  // Recover can act on a recorded launch without ADB, so a server that will not start must
  // not stop it. If recover then fails, that server is reported with the failure.
  const { engine, endpoint } = guard(config, { leaseOnly: true })!;
  let server: LeaseFailure | null = null;
  await ensureAdbServer(config, endpoint).catch((error: unknown) => {
    if (!isFailure(error)) throw error;
    server = error;
  });
  try {
    return await engine.recover(request);
  } catch (error) {
    if (server === null || !isFailure(error)) throw error;
    const adbServer = (server as LeaseFailure).message;
    // An emulator is only confirmed gone through ADB, so without a server "not gone" means
    // "cannot tell". An SDK writer's liveness does not depend on ADB.
    const records = (error.details?.records ?? []) as Array<{ kind: string; code: string | null }>;
    const cannotTell = error.code === "LEASE_NOT_GONE" && records.some((entry) => entry.kind !== "sdk" && entry.code === "LEASE_NOT_GONE");
    return fail(cannotTell ? "ADB_QUERY_FAILED" : error.code, `${error.message}; the ADB server could not be started: ${adbServer}`, { ...error.details, adbServer });
  }
}

/** `lease maintenance on|off`; `requireEmpty` refuses LEASE_NOT_EMPTY in the section that sets it. */
export async function setLeaseMaintenance(config: RuntimeConfig, on: boolean, options: { requireEmpty?: boolean } = {}) {
  return guard(config, { leaseOnly: true })!.engine.maintenance(on ? "on" : "off", !!options.requireEmpty);
}

/** `lease maintenance status`: reads the switch. */
export async function leaseMaintenanceStatus(config: RuntimeConfig) {
  return guard(config, { leaseOnly: true })!.engine.maintenance("status");
}

export interface StartEmulatorRequest {
  name: string;
  /** `cold` (default): no snapshot load; `quick`: quickboot snapshot; `wipe`: wipe data. */
  mode?: StartMode;
  /** Adds `-no-window -no-audio`. */
  headless?: boolean;
  /** Caller emulator options, from the allowlist only. */
  options?: string[];
  /** Start as the holder of this lease (refused with `mode`). */
  lease?: string;
  bootTimeoutSeconds?: number;
}

export interface StartEmulatorResult {
  avdName: string;
  serial: string;
  booted: boolean;
  /** False when the AVD was already running (unleased, or in the lease's session). */
  started: boolean;
  /** Set when this call launched an ordinary emulator; pin it with `pinTarget({handle})`. */
  handle: EmulatorHandle | null;
}

/** Guarded start: returns once the emulator has booted. */
export async function startEmulator(config: RuntimeConfig, request: StartEmulatorRequest): Promise<StartEmulatorResult> {
  validateAvdName(request.name);
  if (request.mode !== undefined && !Object.hasOwn(ORDINARY_MODE_OPTIONS, request.mode)) fail("INVALID_ARGUMENT", `Unknown start mode ${request.mode}; use cold, quick or wipe`);
  validateCallerOptions(request.options ?? []);
  if (request.mode !== undefined && request.lease !== undefined) fail("LEASE_OPTION_REFUSED", "--mode cannot be combined with --lease; leased restarts use lease options; omit --mode");
  const guarded = await connect(config);
  if (guarded) {
    const result = await guarded.engine.startOrdinary(request);
    return { ...result, handle: result.handle as unknown as EmulatorHandle | null };
  }
  if (request.lease !== undefined) fail("LEASE_UNSUPPORTED_PLATFORM", "Emulator leases are supported on macOS on Apple silicon only");
  const mode = request.mode ?? "cold";
  const args = managedOptions(ORDINARY_MODE_OPTIONS[mode], { window: !request.headless, audio: !request.headless }, request.options ?? []);
  if (!(await inspectConfiguredAvd(request.name)).exists) fail("EMULATOR_NOT_FOUND", `No AVD named ${request.name}`, { name: request.name });
  const timeoutMs = (request.bootTimeoutSeconds ?? 180) * 1000;
  const running = await resolveRunningEmulatorByName(config, request.name);
  if (running) {
    await waitForBootCompletion(config, running.serial, timeoutMs);
    return { avdName: request.name, serial: running.serial, booted: true, started: false, handle: null };
  }
  await spawnEmulator(config, request.name, args);
  const serial = await waitForEmulatorRegistration(config, request.name);
  await waitForBootCompletion(config, serial, timeoutMs);
  const handle: UnleasedHandle = { unleased: true, avd: request.name, serial };
  return { avdName: request.name, serial, booted: true, started: true, handle: handle as unknown as EmulatorHandle };
}

function validateSerial(serial: string): void {
  if (!/^emulator-\d+$/.test(serial)) fail("INVALID_ARGUMENT", "A serial of the form emulator-<port> is required", { serial });
}

/** The configured AVD a listed emulator runs (unleased paths). */
async function localAvdOf(config: RuntimeConfig, serial: string): Promise<string> {
  const listed = (await listDevices(config)).find((device) => device.serial === serial);
  if (!listed) fail("EMULATOR_NOT_RUNNING", `${serial} is not running`, { serial });
  if (listed.state !== "device") fail("ADB_QUERY_FAILED", `${serial} is ${listed.state}`, { serial, state: listed.state });
  let name: string;
  try {
    name = await getRunningEmulatorAvdName(config, serial);
  } catch (error) {
    fail("ADB_QUERY_FAILED", `Could not identify the AVD ${serial} runs: ${(error as Error).message}`, { serial });
  }
  let exists = false;
  try { exists = (await inspectConfiguredAvd(name)).exists; } catch { exists = false; }
  if (!exists) fail("EMULATOR_UNKNOWN_AVD", `${serial} runs ${name}, an AVD this host does not define`, { serial, name });
  return name;
}

/** Guarded stop by serial. With `lease`, it is `releaseLease({lease, stop: true})` for that serial. */
export async function stopEmulator(config: RuntimeConfig, request: { serial: string; lease?: string }) {
  validateSerial(request.serial);
  const guarded = await connect(config);
  if (guarded) return guarded.engine.stopOrdinary(request);
  if (request.lease !== undefined) fail("LEASE_UNSUPPORTED_PLATFORM", "Emulator leases are supported on macOS on Apple silicon only");
  const avdName = await localAvdOf(config, request.serial);
  const result = await runAdb({ ...config, deviceId: request.serial }, ["emu", "kill"]);
  if (result.code !== 0) throw { code: "EMULATOR_STOP_FAILED", message: result.stderr || `Failed to stop ${request.serial}`, details: { serial: request.serial } };
  return { avdName, serial: request.serial, stopped: true };
}

type PinFrom = { handle: EmulatorHandle } | { lease: string } | { serial: string };

/**
 * Issues a target for guarded settings writes. On a supported Mac: only while the
 * handle's launch still serves it, the lease is ready, or the serial runs a local AVD
 * no record claims. Elsewhere: the serial must run a configured AVD; its boot ID is
 * captured and rechecked before every write.
 */
export async function pinTarget(config: RuntimeConfig, from: PinFrom): Promise<PinnedTarget> {
  const guarded = await connect(config);
  if (guarded) {
    if ("handle" in from) {
      const handle = from.handle as unknown as EngineHandle | UnleasedHandle;
      if ("unleased" in handle) fail("LEASE_TARGET_CHANGED", "The handle was not issued by a guarded start");
      return (await guarded.engine.pinTarget({ handle })) as unknown as PinnedTarget;
    }
    if ("serial" in from) validateSerial(from.serial);
    return (await guarded.engine.pinTarget(from)) as unknown as PinnedTarget;
  }
  if ("lease" in from) fail("LEASE_UNSUPPORTED_PLATFORM", "Emulator leases are supported on macOS on Apple silicon only");
  const handle = "handle" in from ? (from.handle as unknown as EngineHandle | UnleasedHandle) : null;
  const serial = handle ? handle.serial : (from as { serial: string }).serial;
  validateSerial(serial);
  const avd = await localAvdOf(config, serial);
  if (handle && avd !== handle.avd) fail("LEASE_TARGET_CHANGED", `${serial} no longer runs ${handle.avd}`);
  const target: UnleasedTarget = { unleased: true, avd, serial, bootId: await readBootId(config, serial) };
  return target as unknown as PinnedTarget;
}

/** A guarded `settings put` to a pinned target. */
export async function writeDeviceSetting(config: RuntimeConfig, target: PinnedTarget, setting: { namespace: "system" | "secure" | "global"; key: string; value: string }) {
  validateDeviceSetting(setting);
  const pinned = target as unknown as EngineTarget | UnleasedTarget;
  const guarded = await connect(config);
  if (guarded) {
    if ("bootId" in pinned) fail("LEASE_TARGET_CHANGED", "The target was not pinned by a guarded pin");
    return guarded.engine.writeDeviceSetting(pinned as EngineTarget, setting);
  }
  if (!("bootId" in pinned)) fail("LEASE_TARGET_CHANGED", "The target was not pinned on this platform");
  const changed = () => fail("LEASE_TARGET_CHANGED", `${pinned.serial} no longer matches the pinned target`);
  let avd: string;
  try { avd = await localAvdOf(config, pinned.serial); } catch { return changed(); }
  if (avd !== pinned.avd) changed();
  let bootId: string;
  try { bootId = await readBootId(config, pinned.serial); } catch { return changed(); }
  if (bootId !== pinned.bootId) changed();
  const result = await runAdb({ ...config, deviceId: pinned.serial }, ["shell", `settings put ${setting.namespace} ${setting.key} '${setting.value}'`], { timeoutMs: 30_000 });
  if (result.code !== 0) fail("ADB_QUERY_FAILED", `settings put failed on ${pinned.serial}`, { exitCode: result.code });
  return { serial: pinned.serial, ...setting };
}

