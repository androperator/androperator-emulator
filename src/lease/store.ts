// The lease root: records, maintenance switch and launch logs (docs/lease-states.md,
// "Terms" and "Records"). Every function here runs inside a fleet-lock section.
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { userInfo } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { fail } from "./errors.js";
import { parseRecord, type CorruptRecord, type LeaseFileRecord } from "./records.js";

export function defaultLeaseRoot(): string {
  // getpwuid, never $HOME: every tool on the account must agree on one root.
  return join(userInfo().homedir, ".androperator", "emulators");
}

/** Whether `path` lies on a local filesystem, from `/sbin/mount` output: the longest
 * mount point containing it must carry the `local` flag. The fleet lock and atomic
 * record writes rely on local semantics, so network filesystems are refused. */
export function mountIsLocal(mountOutput: string, path: string): boolean {
  let best: { point: string; local: boolean } | null = null;
  for (const line of mountOutput.split("\n")) {
    const match = / on (.+) \(([^()]*)\)$/.exec(line.trim());
    if (!match) continue;
    const point = match[1];
    const contains = point === "/" || path === point || path.startsWith(`${point}/`);
    if (contains && (!best || point.length > best.point.length)) {
      best = { point, local: match[2].split(",").map((flag) => flag.trim()).includes("local") };
    }
  }
  return best?.local === true;
}

export interface StoredRecord {
  file: string;
  name: string;
  record: LeaseFileRecord;
}

export interface Fleet {
  records: StoredRecord[];
  corrupt: CorruptRecord[];
}

const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

export class LeaseStore {
  readonly root: string;
  readonly leases: string;
  readonly logs: string;
  readonly lockFile: string;

  constructor(root: string) {
    this.root = root;
    this.leases = join(root, "leases");
    this.logs = join(root, "logs");
    this.lockFile = join(root, "fleet.lock");
  }

  /** Creates the root with private modes. Safe to call before taking the lock. */
  ensure(): void {
    try {
      for (const dir of [this.root, this.leases, this.logs]) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        chmodSync(dir, 0o700);
      }
      closeSync(openSync(this.lockFile, "a", 0o600));
      chmodSync(this.lockFile, 0o600);
    } catch (error) {
      fail("LEASE_STORE_ERROR", `Cannot prepare the lease root ${this.root}: ${(error as Error).message}`, { root: this.root });
    }
    // Leases run only on macOS (createLeaseEngine refuses other platforms); the package's
    // Linux test runs drive the engine over a simulated host and skip this macOS check.
    if (process.platform !== "darwin") return;
    let local = false;
    try {
      local = mountIsLocal(execFileSync("/sbin/mount", { encoding: "utf8", timeout: 5_000 }), realpathSync(this.root));
    } catch { /* cannot tell: refused below */ }
    if (!local) fail("LEASE_STORE_ERROR", `The lease root ${this.root} is not on a local filesystem`, { root: this.root });
  }

  fileFor(name: string): string {
    if (!NAME.test(name)) fail("LEASE_STORE_ERROR", `Invalid AVD name for a record: ${name}`);
    return join(this.leases, `${name}.json`);
  }

  /** Every record. An unreadable directory is an error, never an empty fleet. */
  read(): Fleet {
    let entries: string[];
    try {
      entries = readdirSync(this.leases);
    } catch (error) {
      fail("LEASE_STORE_ERROR", `Cannot read ${this.leases}: ${(error as Error).message}`, { root: this.root });
    }
    const fleet: Fleet = { records: [], corrupt: [] };
    for (const entry of entries.sort()) {
      if (!entry.endsWith(".json") || entry.startsWith(".")) continue;
      const name = entry.slice(0, -".json".length);
      const file = join(this.leases, entry);
      let text: string;
      try {
        text = readFileSync(file, "utf8");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        fail("LEASE_STORE_ERROR", `Cannot read ${file}: ${(error as Error).message}`, { file });
      }
      const parsed = NAME.test(name) ? parseRecord(text, name, file) : { kind: "corrupt" as const, file, name, reason: "invalid file name" };
      if (parsed.kind === "corrupt") fleet.corrupt.push(parsed);
      else fleet.records.push({ file, name, record: parsed });
    }
    return fleet;
  }

  /** Atomic replace: temporary file in leases/, fsync, rename, fsync the directory. */
  write(record: LeaseFileRecord): string {
    // On APFS a file whose name differs only in case is the same file, and a rename onto
    // it keeps the existing name: name the file as it already exists. Callers find such a
    // record through case-insensitive lookups and replace it deliberately.
    let entries: string[] = [];
    try { entries = readdirSync(this.leases); } catch { /* read() reports an unreadable directory */ }
    const existing = entries.find((entry) => entry.endsWith(".json") && entry.toLowerCase() === `${record.avd}.json`.toLowerCase());
    const file = existing ? join(this.leases, existing) : this.fileFor(record.avd);
    const text = `${JSON.stringify(record, null, 2)}\n`;
    // Never write what read() would call corrupt: such a record blocks its AVD until deleted by hand.
    const checked = parseRecord(text, record.avd, file);
    if (checked.kind === "corrupt") fail("LEASE_STORE_ERROR", `Refusing to write an invalid record for ${record.avd}: ${checked.reason}`, { file, reason: checked.reason });
    const temporary = join(this.leases, `.${record.avd}.${randomBytes(4).toString("hex")}.tmp`);
    try {
      const fd = openSync(temporary, "wx", 0o600);
      try {
        writeSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, file);
      this.syncDirectory();
    } catch (error) {
      rmSync(temporary, { force: true });
      fail("LEASE_STORE_ERROR", `Cannot write ${file}: ${(error as Error).message}`, { file });
    }
    return file;
  }

  remove(file: string): void {
    try {
      rmSync(file, { force: true });
      this.syncDirectory();
    } catch (error) {
      fail("LEASE_STORE_ERROR", `Cannot remove ${file}: ${(error as Error).message}`, { file });
    }
  }

  maintenance(): boolean {
    try {
      statSync(join(this.root, "maintenance"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      fail("LEASE_STORE_ERROR", `Cannot read the maintenance switch: ${(error as Error).message}`);
    }
  }

  setMaintenance(on: boolean): void {
    const file = join(this.root, "maintenance");
    try {
      if (on) closeSync(openSync(file, "a", 0o600));
      else rmSync(file, { force: true });
      this.syncDirectory(this.root);
    } catch (error) {
      fail("LEASE_STORE_ERROR", `Cannot change the maintenance switch: ${(error as Error).message}`);
    }
  }

  private syncDirectory(dir = this.leases): void {
    const fd = openSync(dir, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
}
