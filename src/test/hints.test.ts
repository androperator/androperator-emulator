// The guidance beside CLI results (src/hints.ts): every code is classified, every command
// it names exists, the risky ones appear only where they are safe to suggest, and nothing
// another holder wrote or owns gets into it.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { CLI_NAME, commands, leaseCommands } from "../commands.js";
import { ERROR_CODES } from "../errors.js";
import { errorHint, resultHint } from "../hints.js";
import { LEASE_ERROR_CODES } from "../lease/errors.js";

const L = "0123abcd";
const HOLDER = "dead0bee";
const holder = (staleReason: string | null) => ({ lease: HOLDER, owner: { label: "SENTINEL", worktree: "SENTINEL", host: "SENTINEL" }, purpose: "SENTINEL", expiresAt: "2026-01-01T00:00:00.000Z", expiresInSeconds: 9, staleReason });
const entry = { kind: "lease", id: HOLDER, file: "SENTINEL", action: "kept", code: null };

/** [code, branch, details]: one row for every branch that has a hint. */
const HINTED: Array<[string, string, Record<string, unknown>]> = [
  ["LEASE_HELD", "live", { avd: "Pixel", holder: holder(null), retryable: true }],
  ["LEASE_HELD", "stale", { avd: "Pixel", holder: holder("expired"), retryable: true }],
  ["LEASE_HELD", "phone live", { phone: "R5", holder: holder(null), retryable: true }],
  ["LEASE_HELD", "phone stale", { phone: "R5", holder: holder("expired"), retryable: true }],
  ["LEASE_WRONG_DEVICE", "phone", { lease: L, phone: "R5" }],
  ["PHONE_ON_HOLD", "", { phone: "R5", note: "SENTINEL", endedLease: HOLDER }],
  ["PHONE_NOT_CONNECTED", "", { phone: "R5", unreadable: [] }],
  ["PHONE_UNIDENTIFIED", "ambiguous", { phones: ["R5", "R6"] }],
  ["PHONE_UNIDENTIFIED", "no serial", { transports: ["R5"] }],
  ["LEASE_HELD", "transient", { retryable: true }],
  ["LEASE_HELD", "recover", { records: [{ ...entry, code: "LEASE_HELD", state: "ready" }], files: [] }],
  ["LEASE_HELD", "recover too early", { records: [{ ...entry, code: "LEASE_HELD", state: "stopping" }], files: [] }],
  ["LEASE_RESERVED", "recover", { records: [entry], files: [] }],
  ["ADB_QUERY_FAILED", "recover", { records: [entry], files: [] }],
  ["LEASE_ENDPOINT_MISMATCH", "recover", { records: [entry], files: [] }],
  ["LEASE_NOT_GONE", "recover", { records: [entry], recover: true }],
  ["LEASE_CONFLICTING_RECORDS", "recover", { records: [entry], files: [] }],
  ["LEASE_CORRUPT_RECORD", "recover", { records: [entry] }],
  ["LEASE_RUNNING_UNLEASED", "running", { avd: "Pixel" }],
  ["LEASE_RUNNING_UNLEASED", "reclaiming", { avd: "Pixel", reclaiming: true }],
  ["LEASE_RUNNING_UNLEASED", "transient", { retryable: true }],
  ["LEASE_RESERVED", "reserved", { avd: "Pixel", record: "res-1" }],
  ["LEASE_NONE_AVAILABLE", "busy", { excluded: [], retryable: true }],
  ["LEASE_NONE_AVAILABLE", "blocked", { excluded: [] }],
  ["LEASE_NO_MATCHING_AVD", "", {}], ["LEASE_MAINTENANCE", "", {}], ["LEASE_NOT_EMPTY", "", { files: [] }],
  ["EMULATOR_ALREADY_RUNNING", "", {}],
  ["EMULATOR_UNKNOWN_AVD", "named", { serial: "emulator-5554", name: "Gone" }],
  ["EMULATOR_UNKNOWN_AVD", "another program", { serial: "emulator-5554", name: null }],
  ["LEASE_NOT_FOUND", "", { lease: L }], ["LEASE_EXPIRED", "", { lease: L }],
  ["LEASE_NOT_READY", "booting", { lease: L, state: "booting" }],
  ["LEASE_NOT_READY", "stopping", { lease: L, state: "stopping" }],
  ["LEASE_NOT_READY", "failed", { lease: L, state: "failed" }],
  ["LEASE_MARKER_FAILED", "", { lease: L }],
  ["LEASE_WRONG_DEVICE", "asked for another", { lease: L, serial: "emulator-5554" }],
  ["LEASE_WRONG_DEVICE", "taken over", { lease: L }],
  ["LEASE_MARKER_MISMATCH", "", { lease: L }], ["LEASE_REBOOTED", "", { lease: L, avd: "Pixel" }],
  ["LEASE_BOOT_UNCONFIRMED", "", { lease: L }], ["LEASE_HANDOFF_FAILED", "", { lease: L, avd: "Pixel" }],
  ["EMULATOR_BOOT_TIMEOUT", "kept", { lease: L, avd: "Pixel", leaseKept: true, log: "/l" }],
  ["EMULATOR_BOOT_TIMEOUT", "not kept", { lease: L, avd: "Pixel", leaseKept: false, log: "/l" }],
  ["EMULATOR_BOOT_TIMEOUT", "unleased", { serial: "emulator-5554" }],
  ["EMULATOR_BOOT_TIMEOUT", "record left", { lease: L, avd: "Pixel", leaseKept: true, log: "/l", recover: true }],
  ["LEASE_NOT_GONE", "own lease", { lease: L, avd: "Pixel", recover: true }],
  ["LEASE_NOT_GONE", "reclaiming", { avd: "Pixel", recover: true }],
  ["LEASE_NOT_GONE", "create or delete", { name: "Pixel", recover: true }],
  ["LEASE_NOT_GONE", "stop", { avd: "Pixel", serial: "emulator-5554" }],
  ["LEASE_COMMAND_TIMEOUT", "record left", { name: "Pixel", recover: true }],
  ["LEASE_PORT_BUSY", "own lease", { lease: L, port: 5554 }],
  ["LEASE_PORT_BUSY", "asked for", { port: 5554, retryable: true }],
  ["LEASE_PORT_BUSY", "all", { retryable: true }],
  ["ADB_QUERY_FAILED", "", {}], ["LEASE_LOCK_TIMEOUT", "", { holders: [] }], ["LEASE_STORE_ERROR", "", {}],
  ["LEASE_HELPER_UNAVAILABLE", "", {}], ["LEASE_UNSUPPORTED_PLATFORM", "", {}],
  ["LEASE_ENDPOINT_MISMATCH", "", { recorded: "tcp:127.0.0.1:5038" }], ["LEASE_REMOTE_ENDPOINT", "", { source: "ADB_SERVER_SOCKET" }],
  ["LEASE_CORRUPT_RECORD", "", { file: "/f" }],
  ["LEASE_CONFLICTING_RECORDS", "", { avd: "Pixel", files: [] }],
  ["EMULATOR_NOT_FOUND", "", { name: "Pixel" }], ["EMULATOR_NOT_RUNNING", "", { serial: "emulator-5554" }],
  ["EMULATOR_START_FAILED", "record left", { avd: "Pixel", recover: true }],
  ["EMULATOR_START_FAILED", "exited", { avd: "Pixel", log: "/l", exited: true }],
  ["EMULATOR_START_FAILED", "exited, lease kept", { lease: L, avd: "Pixel", leaseKept: true, log: "/l", exited: true }],
  ["EMULATOR_START_FAILED", "exited, record left", { lease: L, avd: "Pixel", leaseKept: true, log: "/l", exited: true, recover: true }],
  ["ANDROID_AVD_ALREADY_EXISTS", "", { name: "Pixel" }], ["ANDROID_SDK_TOOL_MISSING", "", {}],
];

/** Failures whose message is enough, or that carry an SDK tool's own output. */
const UNHINTED: Array<[string, Record<string, unknown>]> = [
  ["LEASE_TARGET_CHANGED", {}], ["LEASE_OPTION_REFUSED", { option: "-port" }],
  ["LEASE_NOT_FOUND", {}], ["LEASE_COMMAND_TIMEOUT", { name: "Pixel", recover: false }],
  ["LEASE_BOOT_UNCONFIRMED", {}], ["EMULATOR_BOOT_TIMEOUT", {}], ["EMULATOR_START_FAILED", { errno: 2 }],
  ...Object.values(ERROR_CODES).filter((code) => /^(INVALID_ARGUMENT|ANDROID_(?!SDK_TOOL_MISSING|AVD_ALREADY_EXISTS)|.*DHU|DESKTOP)|_FAILED$/.test(code) && !HINTED.some(([hinted]) => hinted === code)).map((code): [string, Record<string, unknown>] => [code, {}]),
];

const SUCCESSES: Array<[string, unknown, { leased: boolean; leases: boolean }]> = [
  ["lease acquire", { lease: L, serial: "emulator-5554" }, { leased: false, leases: true }],
  ["lease acquire", { lease: L, phone: "R5", serial: "192.168.1.5:5555" }, { leased: false, leases: true }],
  ["lease restart", { lease: L, serial: "emulator-5554" }, { leased: false, leases: true }],
  ["lease check", { lease: L, serial: "emulator-5554", expiresInSeconds: 120 }, { leased: false, leases: true }],
  ["start", { avdName: "Pixel", serial: "emulator-5554", started: true }, { leased: false, leases: true }],
  ["start", { avdName: "Pixel", serial: "emulator-5554", started: false }, { leased: false, leases: true }],
];

const all = (cli?: string) => [
  ...HINTED.map(([code, branch, details]) => ({ id: `${code} ${branch}`.trim(), hint: errorHint({ code, details }, cli) })),
  ...SUCCESSES.map(([command, data, options]) => ({ id: `${command} ${(data as { started?: boolean }).started ?? ""}`.trim(), hint: resultHint(command, data, options, cli) })),
];

describe("hints", () => {
  test("every code is classified: it has a hint, or is listed as needing none", () => {
    for (const { id, hint } of all()) assert.ok(hint, `${id} has no hint`);
    for (const [code, details] of UNHINTED) assert.equal(errorHint({ code, details }), undefined, code);
    const classified = new Set([...HINTED, ...UNHINTED].map(([code]) => code));
    for (const code of [...LEASE_ERROR_CODES, ...Object.values(ERROR_CODES)]) assert.ok(classified.has(code), `classify ${code}`);
    assert.equal(errorHint({ code: "ENOENT" }), undefined);
    assert.equal(errorHint({}), undefined);
  });

  test("a hint names only commands and flags that exist, with the caller's prefix", () => {
    for (const cli of [CLI_NAME, "their tool"]) {
      for (const { id, hint } of all(cli)) {
        for (const [, command] of hint!.matchAll(/`([^`]+)`/g)) {
          if (!command.startsWith(cli)) {
            assert.match(command, /^--[a-z-]+ \d+m$/, `${id}: ${command}`);
            continue;
          }
          const [verb, sub] = command.slice(cli.length + 1).split(" ");
          const shape = verb === "lease" ? leaseCommands[sub as keyof typeof leaseCommands] : commands[verb as keyof typeof commands];
          assert.ok(shape, `${id}: ${command}`);
          for (const flag of command.match(/--[a-z-]+/g) ?? []) assert.ok(shape.includes(flag), `${id}: ${flag} in ${command}`);
        }
        if (cli !== CLI_NAME) assert.equal(hint!.includes(CLI_NAME), false, id);
      }
    }
  });

  test("commands that can take or destroy another task's work are suggested only where listed", () => {
    const allowed: Record<string, string[]> = {
      "--reclaim": ["LEASE_HELD stale", "LEASE_HELD phone stale", "LEASE_RUNNING_UNLEASED reclaiming"],
      "--take-running": ["LEASE_REBOOTED", "LEASE_RUNNING_UNLEASED reclaiming", "LEASE_RUNNING_UNLEASED running", "start true"],
      "--replace": ["ANDROID_AVD_ALREADY_EXISTS"],
      "lease recover": ["LEASE_HELD stale", "LEASE_RESERVED reserved", "LEASE_NOT_GONE own lease", "LEASE_NOT_GONE reclaiming", "LEASE_NOT_GONE create or delete", "LEASE_COMMAND_TIMEOUT record left", "LEASE_CONFLICTING_RECORDS", "EMULATOR_START_FAILED record left", "EMULATOR_START_FAILED exited, record left", "EMULATOR_BOOT_TIMEOUT record left"],
      "lease maintenance": [], "lease hold --": [], unhold: [],
    };
    for (const [token, ids] of Object.entries(allowed)) {
      assert.deepEqual(all().filter(({ hint }) => hint!.includes(token)).map(({ id }) => id).sort(), [...ids].sort(), token);
    }
  });

  test("a hint quotes no other holder's lease or text, and only well-formed names", () => {
    for (const { id, hint } of all()) assert.doesNotMatch(hint!, /SENTINEL|dead0bee/, id);
    const hostile = "x`; rm -rf ~ #";
    for (const [code, branch, details] of HINTED) {
      const bad = Object.fromEntries(Object.entries(details).map(([key, value]) => [key, ["lease", "avd", "name", "serial"].includes(key) && value ? hostile : value]));
      assert.equal(errorHint({ code, details: bad })!.includes("rm -rf"), false, `${code} ${branch}`);
    }
    assert.match(errorHint({ code: "LEASE_EXPIRED", details: { lease: hostile } })!, /--lease ID`/);
  });

  test("a failure that can last is never answered with retries alone", () => {
    // ADB_QUERY_FAILED also covers ps, lsof and an unreadable AVD home, which a sandbox can block for good.
    for (const details of [{}, { records: [entry] }]) {
      const hint = errorHint({ code: "ADB_QUERY_FAILED", details })!;
      assert.match(hint, /Retry once.*If it fails again.*user/s);
      assert.doesNotMatch(hint, /ADB gave/);
    }
    assert.match(errorHint({ code: "LEASE_HANDOFF_FAILED", details: { lease: L, avd: "Pixel" } })!, /once.*If it fails again.*another AVD/s);
  });

  test("a hint that says to retry or wait also says what to do when that does not help", () => {
    const next = /\bif (it|that|this|they|the port|restart|none|yours)\b[^.;:]*\b(again|too|still|stays|fails|not|refuse[sd]?|is|are)\b/i;
    for (const { id, hint } of all()) {
      if (/\b(retry|retrying|once|wait for|wait with|try again)\b/i.test(hint!)) assert.match(hint!, next, `${id}: ${hint}`);
      assert.doesNotMatch(hint!, /retry shortly|retry later/i, id);
    }
  });

  test("a flag outside a full command is one the refused command itself accepts", () => {
    // Only the listed failures come from a single command, whose own flags may be named bare.
    const own: Record<string, string> = {
      LEASE_NONE_AVAILABLE: leaseCommands.acquire, LEASE_NO_MATCHING_AVD: leaseCommands.acquire, LEASE_HANDOFF_FAILED: leaseCommands.acquire,
      LEASE_PORT_BUSY: leaseCommands.acquire, "EMULATOR_BOOT_TIMEOUT not": leaseCommands.acquire, ANDROID_AVD_ALREADY_EXISTS: commands.create,
    };
    for (const { id, hint } of all()) {
      const shape = own[id.split(" ")[0]] ?? own[id.split(" ").slice(0, 2).join(" ")] ?? "";
      const bare = hint!.replace(new RegExp(`\\x60${CLI_NAME} [^\\x60]*\\x60`, "g"), "");
      for (const flag of bare.match(/--[a-z-]+/g) ?? []) assert.ok(shape.includes(flag), `${id}: bare ${flag} in "${hint}"`);
    }
  });

  test("success hints stay quiet when there is nothing to avoid", () => {
    const here = { leased: false, leases: true };
    assert.equal(resultHint("lease check", { lease: L, expiresInSeconds: 900 }, here), undefined);
    assert.equal(resultHint("start", { started: true }, { leased: true, leases: true }), undefined);
    assert.equal(resultHint("start", { started: true }, { leased: false, leases: false }), undefined);
    for (const command of ["list", "stop", "lease status", "lease release", "lease renew"]) assert.equal(resultHint(command, {}, here), undefined, command);
  });
});
