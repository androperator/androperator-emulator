// How the public API reaches leases on this host: the platform check, the packaged
// helper and its probe, and engine construction. Internal: the package entry point does
// not export this module, and the package's export map denies its subpath, so only this
// package's own tests can replace the backend (to run the API on a simulated host).
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import type { Endpoint } from "./endpoint.js";
import type { LeaseEngine } from "./engine.js";
import { createLeaseEngine, leasesSupported, packagedHelperPath } from "./factory.js";
import { defaultLeaseRoot } from "./store.js";

export type HelperProbe = { ok: true } | { ok: false; reason: "helper-missing" | "helper-probe-failed"; message: string };

export interface LeaseBackend {
  /** macOS on Apple silicon. Elsewhere guarded operations run unleased. */
  platformSupported(): boolean;
  root(): string;
  helper(): string;
  probe(): HelperProbe;
  engine(emulatorPath: string, endpoint: Endpoint): LeaseEngine;
}

const PROBE_TIMEOUT_MS = 5_000;

/** Runs `lease-helper version` once, bounded; success needs exit 0 and `{ok: true, protocol: 2}`. */
export function probeHelper(helper: string): HelperProbe {
  if (!existsSync(helper)) return { ok: false, reason: "helper-missing", message: `The lease helper is missing: ${helper}` };
  const result = spawnSync(helper, ["version"], { encoding: "utf8", timeout: PROBE_TIMEOUT_MS, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error || result.status !== 0) {
    return { ok: false, reason: "helper-probe-failed", message: `The lease helper failed its probe: ${result.error?.message ?? `exit ${result.status ?? result.signal}`}` };
  }
  try {
    const reply = JSON.parse(result.stdout.trim()) as { ok?: unknown; protocol?: unknown };
    if (reply.ok === true && reply.protocol === 2) return { ok: true };
  } catch {
    // Reported below.
  }
  return { ok: false, reason: "helper-probe-failed", message: `The lease helper reported an unsupported protocol: ${result.stdout.trim().slice(0, 200)}` };
}

const packaged: LeaseBackend = {
  platformSupported: leasesSupported,
  root: defaultLeaseRoot,
  helper: packagedHelperPath,
  probe: () => probeHelper(packagedHelperPath()),
  engine: (emulatorPath, endpoint) => createLeaseEngine({ emulatorPath, endpoint }),
};

let current: LeaseBackend = packaged;

export function leaseBackend(): LeaseBackend {
  return current;
}

/** Tests only: run the API against another backend (null restores the packaged one). */
export function setLeaseBackendForTests(backend: LeaseBackend | null): void {
  current = backend ?? packaged;
}
