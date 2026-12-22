// AVD discovery for leases: names, content directories (realpath) and form, read the
// way the emulator reads them (docs/lease-states.md, deviation 8).
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join } from "node:path";
import type { AvdInfo } from "./host.js";

/** The AVD home, with symlinks resolved so it compares equal to discovered directories
 * (which are realpaths). The engine passes it on as ANDROID_AVD_HOME to every emulator
 * launch and SDK command, so all of them use this one home. */
export function leaseAvdHome(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.ANDROID_AVD_HOME?.trim() ? env.ANDROID_AVD_HOME.trim()
    : env.ANDROID_USER_HOME?.trim() ? join(env.ANDROID_USER_HOME.trim(), "avd")
    : join(userInfo().homedir, ".android", "avd");
  try { return realpathSync(home); } catch { return home; }
}

function readIni(path: string): Record<string, string> {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return {}; }
  const map: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    const index = line.indexOf("=");
    if (!line || line.startsWith("#") || index <= 0) continue;
    map[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return map;
}

export function formFor(device: string | undefined, sysdir: string): AvdInfo["form"] {
  const text = `${device ?? ""} ${sysdir}`.toLowerCase();
  const words = new Set(text.split(/[^a-z0-9_]+/)); // Keeps nexus_9 whole (the Python split never matched it).
  if (text.includes("wear")) return "wear";
  if (words.has("tv") || text.includes("android-tv") || text.includes("google-tv")) return "tv";
  if (text.includes("automotive")) return "auto";
  if (text.includes("fold") || text.includes("flip")) return "fold";
  if (text.includes("tablet") || ["nexus_7", "nexus_9", "nexus_10"].some((w) => words.has(w))) return "tablet";
  return "phone";
}

const isDir = (path: string) => { try { return statSync(path).isDirectory(); } catch { return false; } };

export function discoverAvds(home: string = leaseAvdHome()): AvdInfo[] {
  let entries: string[];
  try { entries = readdirSync(home); } catch { return []; }
  const avds: AvdInfo[] = [];
  for (const entry of entries.filter((e) => e.endsWith(".ini")).sort()) {
    const name = entry.slice(0, -4);
    const pointer = readIni(join(home, entry));
    let dir = pointer.path ? pointer.path : join(home, `${name}.avd`);
    if (!isDir(dir) && pointer["path.rel"]) dir = join(dirname(home), pointer["path.rel"]);
    const config = readIni(join(dir, "config.ini"));
    if (Object.keys(config).length === 0) continue;
    const sysdir = config["image.sysdir.1"] ?? "";
    const api = /android-(\d+)/.exec(sysdir) ?? /android-(\d+)/.exec(pointer.target ?? "");
    const tags = `${config["tag.ids"] ?? ""},${config["tag.id"] ?? ""}`;
    let path: string;
    try { path = realpathSync(dir); } catch { continue; }
    avds.push({
      name,
      path,
      api: api ? Number(api[1]) : null,
      form: formFor(config["hw.device.name"], sysdir),
      playStore: config["PlayStore.enabled"] === "true" || tags.includes("playstore"),
    });
  }
  return avds;
}

/**
 * Reconcile's file check for a finished SDK writer (docs/lease-states.md, R4): a delete
 * leaves the AVD's directory and `.ini` both absent or both present; a create or
 * replace leaves both present and parseable, or, if it failed cleanly, both absent.
 */
export function sdkFilesConsistent(record: { operation: "create" | "replace" | "delete"; name: string; path: string }, home: string = leaseAvdHome()): boolean {
  const ini = join(home, `${record.name}.ini`);
  const pointer = readIni(ini);
  const iniPresent = Object.keys(pointer).length > 0 || isFile(ini);
  const dir = pointer.path ? pointer.path : join(home, `${record.name}.avd`);
  // Without the .ini nothing points at the directory: the record says which one it was.
  const dirPresent = isDir(dir) || (!iniPresent && isDir(record.path));
  if (record.operation === "delete") return iniPresent === dirPresent;
  if (!iniPresent && !dirPresent) return true;
  return iniPresent && dirPresent && Object.keys(pointer).length > 0 && Object.keys(readIni(join(dir, "config.ini"))).length > 0;
}

const isFile = (path: string) => { try { return statSync(path).isFile(); } catch { return false; } };
