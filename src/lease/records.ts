// Lease records and their strict validation (docs/lease-states.md, "Records").
import { sameName } from "./names.js";

export interface ProcessIdentity {
  pid: number;
  startSec: number;
  startUsec: number;
}

export interface Session {
  /** Null only on ordinary/stopping, when the guest could not be read. */
  bootId: string | null;
  process: ProcessIdentity;
}

export interface Owner {
  label: string | null;
  worktree: string | null;
  host: string | null;
}

export type LaunchPhase = "intent" | "identified" | "granted" | "exec-failed" | "possibly-launched";

export interface Launch {
  id: string;
  mode: string;
  pid: number | null;
  pgid: number | null;
  startSec: number | null;
  startUsec: number | null;
  hostBoot: string;
  launcher: { path: string; sha256: string };
  qemu: { path: string; sha256: string };
  options: string[];
  log: string;
  phase: LaunchPhase;
  registered: boolean;
}

interface Base {
  schema: 2;
  id: string;
  avd: string;
  path: string;
  endpoint: string;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

interface Placed {
  serial: string;
  port: number;
}

interface LeaseFields {
  owner: Owner;
  purpose: string;
  acquiredAt: string;
  expiresAt: string;
  pinned: boolean;
  replaces: string | null;
}

export type LeaseRecord = Base & Placed & LeaseFields & { kind: "lease"; launch: Launch | null } & (
  | { state: "booting"; session: null; expected: Session | null }
  | { state: "ready"; session: Session }
  | { state: "stopping"; session: Session | null; stoppingSince: string }
  | { state: "failed"; session: Session | null }
);

export type IdleRecord = Base & Placed & { kind: "idle"; state: "idle"; session: Session; releasedBy: string };

export type OrdinaryRecord = Base & Placed & { kind: "ordinary"; replaces: string | null } & (
  | { state: "booting"; session: null; launch: Launch; deadline: string }
  | { state: "stopping"; session: Session | null; launch: Launch | null; stoppingSince: string; deadline?: string }
  | { state: "failed"; session: null; launch: Launch; deadline: string }
);

export type SdkRecord = Base & {
  kind: "sdk";
  state: "writing";
  operation: "create" | "replace" | "delete";
  name: string;
  helper: ProcessIdentity;
  child: ProcessIdentity | null;
  pgid: number;
  hostBoot: string;
};

export type LeaseFileRecord = LeaseRecord | IdleRecord | OrdinaryRecord | SdkRecord;

/** A lease on a phone. Unlike an emulator lease it has no session: a reboot or a
 *  reconnect does not end it, and nothing is written to the phone. */
export interface PhoneLeaseRecord {
  schema: 2;
  kind: "phone";
  id: string;
  /** The hardware serial, which also names the file. */
  phone: string;
  model: string | null;
  owner: Owner;
  purpose: string;
  acquiredAt: string;
  expiresAt: string;
}

export interface PhoneHoldRecord {
  schema: 2;
  kind: "hold";
  phone: string;
  model: string | null;
  note: string | null;
  createdAt: string;
  /** The lease this hold ended, so that its holder learns why it is gone. */
  endedLease: string | null;
}

export type PhoneRecord = PhoneLeaseRecord | PhoneHoldRecord;

/** Hardware serials a record file can be named after. */
export const PHONE_SERIAL = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;

export interface CorruptRecord {
  kind: "corrupt";
  file: string;
  name: string;
  reason: string;
}

const HEX8 = /^[0-9a-f]{8}$/;
const PREFIX = { lease: "", idle: "idle-", ordinary: "res-", sdk: "res-" } as const;
const SERIAL = /^emulator-(\d+)$/;

class Invalid extends Error {}
const bad = (reason: string): never => { throw new Invalid(reason); };

type Obj = Record<string, unknown>;
function object(value: unknown, what: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) bad(`${what} must be an object`);
  return value as Obj;
}
function exactKeys(value: Obj, keys: string[], what: string): void {
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  const missing = keys.filter((key) => !Object.hasOwn(value, key));
  if (extra.length) bad(`${what} has unknown fields: ${extra.join(", ")}`);
  if (missing.length) bad(`${what} is missing fields: ${missing.join(", ")}`);
}
function str(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) bad(`${what} must be a nonempty string`);
  return value as string;
}
function optStr(value: unknown, what: string): string | null {
  return value === null ? null : str(value, what);
}
function int(value: unknown, what: string, min = 0): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min) bad(`${what} must be an integer >= ${min}`);
  return value as number;
}
function time(value: unknown, what: string): string {
  const text = str(value, what);
  if (!Number.isFinite(Date.parse(text)) || !text.endsWith("Z")) bad(`${what} must be an ISO 8601 UTC time`);
  return text;
}
function bool(value: unknown, what: string): boolean {
  if (typeof value !== "boolean") bad(`${what} must be a boolean`);
  return value as boolean;
}

function identity(value: unknown, what: string): ProcessIdentity {
  const v = object(value, what);
  exactKeys(v, ["pid", "startSec", "startUsec"], what);
  int(v.pid, `${what}.pid`, 1);
  int(v.startSec, `${what}.startSec`);
  if (int(v.startUsec, `${what}.startUsec`) >= 1_000_000) bad(`${what}.startUsec must be below 1000000`);
  return v as unknown as ProcessIdentity;
}

function session(value: unknown, what: string, allowNullBoot = false): Session {
  const v = object(value, what);
  exactKeys(v, ["bootId", "process"], what);
  if (!(allowNullBoot && v.bootId === null)) str(v.bootId, `${what}.bootId`);
  identity(v.process, `${what}.process`);
  return v as unknown as Session;
}

function launch(value: unknown): Launch {
  const v = object(value, "launch");
  exactKeys(v, ["id", "mode", "pid", "pgid", "startSec", "startUsec", "hostBoot", "launcher", "qemu", "options", "log", "phase", "registered"], "launch");
  if (!HEX8.test(str(v.id, "launch.id"))) bad("launch.id must be 8 lowercase hex characters");
  str(v.mode, "launch.mode");
  const phase = v.phase;
  if (!["intent", "identified", "granted", "exec-failed", "possibly-launched"].includes(phase as string)) bad("launch.phase is invalid");
  const identityFields = ["pid", "pgid", "startSec", "startUsec"] as const;
  for (const field of identityFields) {
    if (phase === "intent") { if (v[field] !== null) bad(`launch.${field} must be null in intent`); }
    else int(v[field], `launch.${field}`, field === "pid" || field === "pgid" ? 1 : 0);
  }
  if (phase !== "intent" && (v.startUsec as number) >= 1_000_000) bad("launch.startUsec must be below 1000000");
  str(v.hostBoot, "launch.hostBoot");
  for (const binary of ["launcher", "qemu"] as const) {
    const b = object(v[binary], `launch.${binary}`);
    exactKeys(b, ["path", "sha256"], `launch.${binary}`);
    str(b.path, `launch.${binary}.path`);
    if (!/^[0-9a-f]{64}$/.test(str(b.sha256, `launch.${binary}.sha256`))) bad(`launch.${binary}.sha256 must be 64 lowercase hex characters`);
  }
  if (!Array.isArray(v.options) || v.options.some((option) => typeof option !== "string")) bad("launch.options must be strings");
  str(v.log, "launch.log");
  bool(v.registered, "launch.registered");
  if (v.registered === true && phase === "intent") bad("launch.registered requires an identified launch");
  return v as unknown as Launch;
}

function owner(value: unknown): Owner {
  const v = object(value, "owner");
  exactKeys(v, ["label", "worktree", "host"], "owner");
  for (const field of ["label", "worktree", "host"] as const) optStr(v[field], `owner.${field}`);
  return v as unknown as Owner;
}

const BASE = ["schema", "kind", "id", "avd", "path", "state", "endpoint", "note", "createdAt", "updatedAt"];
const PLACED = ["serial", "port"];
const LEASE = ["owner", "purpose", "acquiredAt", "expiresAt", "pinned", "replaces", "launch", "session"];

/** Field sets per kind/state: the spec's table, as the exact keys each record carries. */
function expectedKeys(kind: string, state: string, v: Obj): string[] | null {
  switch (`${kind}/${state}`) {
    case "lease/booting": return [...BASE, ...PLACED, ...LEASE, "expected"];
    case "lease/ready": return [...BASE, ...PLACED, ...LEASE];
    case "lease/stopping": return [...BASE, ...PLACED, ...LEASE, "stoppingSince"];
    case "lease/failed": return [...BASE, ...PLACED, ...LEASE];
    case "idle/idle": return [...BASE, ...PLACED, "session", "releasedBy"];
    case "ordinary/booting":
    case "ordinary/failed": return [...BASE, ...PLACED, "session", "launch", "deadline", "replaces"];
    case "ordinary/stopping":
      return [...BASE, ...PLACED, "session", "launch", "stoppingSince", "replaces", ...(v.launch !== null && v.launch !== undefined ? ["deadline"] : [])];
    case "sdk/writing": return [...BASE, "operation", "name", "helper", "child", "pgid", "hostBoot"];
    default: return null;
  }
}

/**
 * The record moved to `state` with `changes` applied, carrying exactly the fields the
 * spec's table gives that kind/state: fields of the old state are dropped.
 */
export function withState<R extends LeaseFileRecord>(record: R | LeaseFileRecord, state: LeaseFileRecord["state"], changes: Record<string, unknown> = {}): LeaseFileRecord {
  const next: Obj = { ...record, ...changes, state };
  const keys = expectedKeys(String(next.kind), state, next);
  if (keys === null) throw new Error(`invalid kind/state ${String(next.kind)}/${state}`);
  for (const key of Object.keys(next)) if (!keys.includes(key)) delete next[key];
  return next as unknown as LeaseFileRecord;
}

/** Runs `validate` on the record object in `text`; what it refuses is a corrupt record. */
function parse<R>(text: string, name: string, file: string, validate: (v: Obj) => R): R | CorruptRecord {
  try {
    let parsed: unknown;
    try { parsed = JSON.parse(text); } catch { bad("not valid JSON"); }
    const v = object(parsed, "record");
    if (v.schema !== 2) bad("unknown schema");
    return validate(v);
  } catch (error) {
    if (error instanceof Invalid) return { kind: "corrupt", file, name, reason: error.message };
    throw error;
  }
}

/** Parses a phone record file's text. `name` is the file's hardware serial. */
export function parsePhoneRecord(text: string, name: string, file: string): PhoneRecord | CorruptRecord {
  return parse(text, name, file, (v) => {
    const kind = str(v.kind, "kind");
    if (kind === "phone") {
      exactKeys(v, ["schema", "kind", "id", "phone", "model", "owner", "purpose", "acquiredAt", "expiresAt"], "record");
      if (!HEX8.test(str(v.id, "id"))) bad("id must be 8 lowercase hex characters");
      owner(v.owner);
      str(v.purpose, "purpose");
      time(v.acquiredAt, "acquiredAt");
      time(v.expiresAt, "expiresAt");
    } else if (kind === "hold") {
      exactKeys(v, ["schema", "kind", "phone", "model", "note", "createdAt", "endedLease"], "record");
      optStr(v.note, "note");
      time(v.createdAt, "createdAt");
      if (v.endedLease !== null && !HEX8.test(str(v.endedLease, "endedLease"))) bad("endedLease must be a lease ID");
    } else bad(`invalid kind ${kind}`);
    if (!PHONE_SERIAL.test(name)) bad("invalid file name");
    if (str(v.phone, "phone") !== name) bad(`record names ${String(v.phone)} but is filed under ${name}`);
    optStr(v.model, "model");
    return v as unknown as PhoneRecord;
  });
}

/** Parses a record file's text, or explains why it is corrupt. `name` is the file's AVD name. */
export function parseRecord(text: string, name: string, file: string): LeaseFileRecord | CorruptRecord {
  return parse(text, name, file, (v) => {
    const kind = str(v.kind, "kind");
    const state = str(v.state, "state");
    const keys = expectedKeys(kind, state, v);
    if (keys === null) bad(`invalid kind/state ${kind}/${state}`);
    exactKeys(v, keys!, "record");
    const id = str(v.id, "id");
    const prefix = PREFIX[kind as keyof typeof PREFIX];
    if (!id.startsWith(prefix) || !HEX8.test(id.slice(prefix.length))) bad("id has the wrong form for its kind");
    if (!sameName(str(v.avd, "avd"), name)) bad(`record names ${String(v.avd)} but is filed under ${name}`);
    if (!str(v.path, "path").startsWith("/")) bad("path must be absolute");
    str(v.endpoint, "endpoint");
    optStr(v.note, "note");
    time(v.createdAt, "createdAt");
    time(v.updatedAt, "updatedAt");
    if (keys!.includes("serial")) {
      const match = SERIAL.exec(str(v.serial, "serial"));
      if (match === null) bad("serial must be emulator-<port>");
      int(v.port, "port", 1);
    }
    if (kind === "lease" || kind === "ordinary") {
      if (v.replaces !== null) str(v.replaces, "replaces");
    }
    if (kind === "lease") {
      owner(v.owner);
      str(v.purpose, "purpose");
      time(v.acquiredAt, "acquiredAt");
      time(v.expiresAt, "expiresAt");
      bool(v.pinned, "pinned");
      if (v.launch !== null) launch(v.launch);
      if (state === "ready") session(v.session, "session");
      else if (state === "booting") {
        if (v.session !== null) bad("a booting lease has no session");
        if (v.expected !== null) session(v.expected, "expected");
      } else if (v.session !== null) session(v.session, "session");
      if (state === "stopping") time(v.stoppingSince, "stoppingSince");
    } else if (kind === "idle") {
      session(v.session, "session");
      if (!HEX8.test(str(v.releasedBy, "releasedBy"))) bad("releasedBy must be a lease ID");
    } else if (kind === "ordinary") {
      if (state === "stopping") {
        if (v.session !== null) session(v.session, "session", true);
        if (v.launch !== null) { launch(v.launch); time(v.deadline, "deadline"); }
        time(v.stoppingSince, "stoppingSince");
      } else {
        if (v.session !== null) bad(`an ordinary/${state} record has no session`);
        launch(v.launch);
        time(v.deadline, "deadline");
      }
    } else {
      if (!["create", "replace", "delete"].includes(v.operation as string)) bad("operation is invalid");
      str(v.name, "name");
      identity(v.helper, "helper");
      if (v.child !== null) identity(v.child, "child");
      int(v.pgid, "pgid", 1);
      str(v.hostBoot, "hostBoot");
    }
    return v as unknown as LeaseFileRecord;
  });
}

export function portOfSerial(serial: string): number | null {
  const match = SERIAL.exec(serial);
  return match === null ? null : Number(match[1]);
}

export function sameIdentity(a: ProcessIdentity | null | undefined, b: ProcessIdentity | null | undefined): boolean {
  return a != null && b != null && a.pid === b.pid && a.startSec === b.startSec && a.startUsec === b.startUsec;
}

export function sameSession(a: Session | null | undefined, b: Session | null | undefined): boolean {
  return a != null && b != null && a.bootId !== null && a.bootId === b.bootId && sameIdentity(a.process, b.process);
}
