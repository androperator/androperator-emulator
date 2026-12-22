// The gate every guarded public operation passes: on a supported Mac it yields the
// lease engine (after the helper probe, before any preparatory work); elsewhere it yields
// null and the operation runs unleased. Internal; not exported from the package.
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { isAbsolute, resolve } from "node:path";
import { runAdb } from "../adbClient.js";
import { NodeProcessRunner } from "../processRunner.js";
import type { RuntimeConfig } from "../runtimeConfig.js";
import { leaseBackend } from "./backend.js";
import { resolveEndpoint, type Endpoint } from "./endpoint.js";
import type { LeaseEngine } from "./engine.js";
import { fail } from "./errors.js";
import type { Owner } from "./records.js";

export interface Guarded {
  engine: LeaseEngine;
  endpoint: Endpoint;
}

/**
 * The ADB server this configuration talks to. Injected runners and ADB adapters must
 * declare it (`RuntimeConfig.adbEndpoint`): the engine speaks to the server directly, and
 * records name the endpoint they were made through.
 */
export function endpointFor(config: RuntimeConfig): Endpoint {
  if (config.adbEndpoint !== undefined) return resolveEndpoint({ ADB_SERVER_SOCKET: config.adbEndpoint });
  if (config.adb !== undefined || !(config.runner instanceof NodeProcessRunner)) {
    fail("INVALID_ARGUMENT", "An injected ADB runner or adapter must declare RuntimeConfig.adbEndpoint (for example tcp:127.0.0.1:5037) for guarded operations");
  }
  return resolveEndpoint(process.env);
}

/**
 * Null where leases are unsupported (the caller runs unleased, or refuses with
 * LEASE_UNSUPPORTED_PLATFORM when `leaseOnly`). On a supported Mac a missing or failing
 * helper refuses LEASE_HELPER_UNAVAILABLE: nothing falls back to unleased behavior.
 */
export function guard(config: RuntimeConfig, options: { leaseOnly?: boolean } = {}): Guarded | null {
  const backend = leaseBackend();
  if (!backend.platformSupported()) {
    if (options.leaseOnly) fail("LEASE_UNSUPPORTED_PLATFORM", "Emulator leases are supported on macOS on Apple silicon only");
    return null;
  }
  const probe = backend.probe();
  if (!probe.ok) fail("LEASE_HELPER_UNAVAILABLE", probe.message, { reason: probe.reason, helper: backend.helper() });
  const endpoint = endpointFor(config);
  return { engine: backend.engine(config.emulatorPath, endpoint), endpoint };
}

/**
 * Starts the ADB server on the guarded endpoint, outside any lock section, so the
 * engine's socket client finds it and no lock-inheriting process starts it.
 */
export async function ensureAdbServer(config: RuntimeConfig, endpoint: Endpoint): Promise<void> {
  const result = config.adb
    ? await config.adb(["start-server"], { timeoutMs: 30_000 })
    : await config.runner.run(config.adbPath, ["-P", String(endpoint.port), "start-server"], { timeoutMs: 30_000 });
  if (result.code !== 0) fail("ADB_QUERY_FAILED", result.stderr || `Could not start the ADB server on ${endpoint.key}`, { endpoint: endpoint.key });
}

/** A guard whose operation needs the ADB server. */
export async function connect(config: RuntimeConfig, options: { leaseOnly?: boolean } = {}): Promise<Guarded | null> {
  const guarded = guard(config, options);
  if (guarded) await ensureAdbServer(config, guarded.endpoint);
  return guarded;
}

/** Owner defaults from docs/lease-protocol.md "Common values". */
export function defaultOwner(owner: Partial<Owner> = {}, env: NodeJS.ProcessEnv = process.env): Owner {
  const label = owner.label ?? (env.ANDROPERATOR_LEASE_OWNER || env.CLAUDE_SESSION_ID || env.CODEX_THREAD_ID || null);
  let worktree = owner.worktree;
  if (worktree === undefined) {
    const top = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8", timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] });
    worktree = top.status === 0 && top.stdout.trim() ? top.stdout.trim() : process.cwd();
  }
  const host = owner.host ?? hostname();
  // Any process, from any directory, later checks whether this path still exists: a
  // relative one would make a live lease look abandoned.
  if (worktree && !isAbsolute(worktree)) {
    if (host !== hostname()) fail("INVALID_ARGUMENT", "The owner worktree on another host must be an absolute path", { worktree, host });
    worktree = resolve(worktree);
  }
  return { label, worktree, host };
}

/** Reads the guest's boot ID through the configured ADB (unleased targets). */
export async function readBootId(config: RuntimeConfig, serial: string): Promise<string> {
  const result = await runAdb({ ...config, deviceId: serial }, ["shell", "cat", "/proc/sys/kernel/random/boot_id"], { timeoutMs: 15_000 });
  const bootId = result.stdout.trim();
  if (result.code !== 0 || !bootId) fail("ADB_QUERY_FAILED", `Could not read the boot ID of ${serial}`, { serial });
  return bootId;
}
