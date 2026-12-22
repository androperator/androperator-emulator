// Lease backends for tests: unleased (Linux and Intel Macs) and a supported Mac whose
// engine runs on the simulated host.
import { setLeaseBackendForTests, type HelperProbe, type LeaseBackend } from "../../lease/backend.js";
import type { LeaseEngine } from "../../lease/engine.js";

export function useUnleasedBackend(): void {
  setLeaseBackendForTests({
    platformSupported: () => false,
    root: () => "/nonexistent-lease-root",
    helper: () => "/nonexistent-helper",
    probe: () => ({ ok: false, reason: "helper-missing", message: "unused" }),
    engine: () => { throw new Error("unleased backend has no engine"); },
  });
}

export function useSupportedBackend(engine: LeaseEngine, probe: HelperProbe = { ok: true }): LeaseBackend {
  const backend: LeaseBackend = {
    platformSupported: () => true,
    root: () => "/fake-lease-root",
    helper: () => "/fake/lease-helper",
    probe: () => probe,
    engine: () => engine,
  };
  setLeaseBackendForTests(backend);
  return backend;
}

/** The default under `npm test` (src/test/setup.ts): a test that forgot to pick a backend
 *  must not reach this account's real lease root. */
export function blockPackagedBackend(): void {
  const refuse = (): never => { throw new Error("Tests must select a lease backend (src/test/fakes/leaseBackends.ts)"); };
  setLeaseBackendForTests({ platformSupported: refuse, root: refuse, helper: refuse, probe: refuse, engine: refuse });
}
