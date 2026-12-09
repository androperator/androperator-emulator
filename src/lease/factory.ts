// Builds the lease engine for this Mac from the packaged helper and allowlist.
// The public library API and CLI wire this in phase 3.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { packagedContainmentAllowlist } from "./containment.js";
import { discoverAvds, leaseAvdHome, sdkFilesConsistent } from "./discovery.js";
import { resolveEndpoint } from "./endpoint.js";
import { LeaseEngine } from "./engine.js";
import { fail } from "./errors.js";
import { NodeHost } from "./nodeHost.js";
import { defaultLeaseRoot, LeaseStore } from "./store.js";

export function packagedHelperPath(): string {
  return fileURLToPath(new URL("../../helper/darwin-arm64/lease-helper", import.meta.url));
}

export function leasesSupported(): boolean {
  return process.platform === "darwin" && process.arch === "arm64";
}

export function createLeaseEngine(options: { emulatorPath: string; helper?: string; root?: string; env?: NodeJS.ProcessEnv }): LeaseEngine {
  if (!leasesSupported()) fail("LEASE_UNSUPPORTED_PLATFORM", "Emulator leases are supported on macOS on Apple silicon only");
  const helper = options.helper ?? packagedHelperPath();
  if (!existsSync(helper)) fail("LEASE_HELPER_UNAVAILABLE", `The lease helper is missing: ${helper}`);
  const env = options.env ?? process.env;
  const store = new LeaseStore(options.root ?? defaultLeaseRoot());
  const home = leaseAvdHome(env);
  const host = new NodeHost({ helper, store, endpoint: resolveEndpoint(env), emulatorPath: options.emulatorPath, avds: async () => discoverAvds(home) });
  return new LeaseEngine({ host, store, containment: packagedContainmentAllowlist(), avdHome: home, sdkFilesConsistent: async (record) => sdkFilesConsistent(record, home) });
}
