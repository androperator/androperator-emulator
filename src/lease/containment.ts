// The containment allowlist (docs/lease-protocol.md, "Containment allowlist"): launches
// whose process tree is proven to stay in one process group, by binary and options.
import { readFileSync } from "node:fs";
import type { Launch } from "./records.js";

export interface ContainmentEntry {
  arch: string;
  emulatorVersion: string;
  launcherSha256: string;
  qemuBinary: string;
  qemuSha256: string;
  launchOptions: string[];
}

export class ContainmentAllowlist {
  constructor(readonly entries: ContainmentEntry[]) {}

  static load(file: URL | string): ContainmentAllowlist {
    const data = JSON.parse(readFileSync(file, "utf8")) as { version: number; entries: ContainmentEntry[] };
    if (data.version !== 1 || !Array.isArray(data.entries)) throw new Error("Unsupported containment allowlist");
    return new ContainmentAllowlist(data.entries);
  }

  /** The launch's fingerprints and exact options are listed, and both binaries still hash the same. */
  async covers(launch: Launch, sha256: (path: string) => Promise<string>): Promise<boolean> {
    const entry = this.entries.find((candidate) =>
      candidate.arch === "arm64"
      && candidate.launcherSha256 === launch.launcher.sha256
      && candidate.qemuSha256 === launch.qemu.sha256
      && candidate.launchOptions.length === launch.options.length
      && candidate.launchOptions.every((option, index) => option === launch.options[index]));
    if (!entry) return false;
    try {
      return (await sha256(launch.launcher.path)) === launch.launcher.sha256 && (await sha256(launch.qemu.path)) === launch.qemu.sha256;
    } catch {
      return false;
    }
  }
}

/** The allowlist shipped with the package (dist/containment-allowlist.json). */
export function packagedContainmentAllowlist(): ContainmentAllowlist {
  return ContainmentAllowlist.load(new URL("../containment-allowlist.json", import.meta.url));
}
