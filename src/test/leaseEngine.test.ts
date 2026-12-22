// Behavioral tests for the lease engine against a simulated host
// (docs/lease-states.md). Ported from Redux's test_emulator_lease.py where noted.
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ContainmentAllowlist } from "../lease/containment.js";
import { errorHint } from "../hints.js";
import { LeaseEngine, type AcquireRequest } from "../lease/engine.js";
import { LeaseStore } from "../lease/store.js";
import { withState, type LeaseFileRecord } from "../lease/records.js";
import { FakeLeaseHost, type FakeEmulator } from "./fakes/FakeLeaseHost.js";

let root: string;
let host: FakeLeaseHost;
let store: LeaseStore;
let engine: LeaseEngine;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lease-engine-"));
  host = new FakeLeaseHost();
  store = new LeaseStore(root);
  store.ensure();
  engine = new LeaseEngine({ host, store, containment: new ContainmentAllowlist([]), avdHome: "/avds" });
});
let corruptExpected = false;
beforeEach(() => { corruptExpected = false; });
afterEach(() => {
  // Every record the engine writes must parse: a corrupt one blocks its AVD until deleted by hand.
  const corrupt = store.read().corrupt;
  rmSync(root, { recursive: true, force: true });
  if (!corruptExpected) assert.deepEqual(corrupt.map((c) => c.reason), []);
});

const records = (): LeaseFileRecord[] => store.read().records.map((r) => r.record);
const record = (avd: string) => {
  const corrupt = store.read().corrupt.find((c) => c.name === avd);
  assert.equal(corrupt, undefined, corrupt?.reason);
  return JSON.parse(readFileSync(join(root, "leases", `${avd}.json`), "utf8")) as LeaseFileRecord & Record<string, unknown>;
};
/** A hung guest: adbd answers but shell commands fail, or ADB lists the device offline. Its console still answers. */
const hangGuest = (serial: string, how: "guest" | "offline") => {
  const emulator = host.emulator(serial)!;
  if (how === "guest") emulator.guestOk = false;
  else emulator.offline = true;
};
const acquire = (request: Partial<AcquireRequest> = {}) => engine.acquire({ purpose: "test", ...request });
/** LEASE_HELD names the holder under `holder`; `lease` in an error is always the caller's own. */
function heldBy(error: Record<string, unknown>, lease: string | undefined, staleReason: string | null = null) {
  const details = error.details as { lease?: string; holder: { lease: string; purpose: string; expiresInSeconds: number; staleReason: string | null } };
  assert.ok(lease);
  assert.deepEqual([details.lease, details.holder.lease, details.holder.purpose, details.holder.staleReason], [undefined, lease, "test", staleReason]);
  assert.equal(typeof details.holder.expiresInSeconds, "number");
  assert.equal((error.message as string).includes(lease), false, "the message does not hand out the holder's ID");
}
async function rejects(promise: Promise<unknown>, code: string): Promise<Record<string, unknown>> {
  try {
    await promise;
  } catch (error) {
    assert.equal((error as { code: string }).code, code, JSON.stringify(error));
    return error as Record<string, unknown>;
  }
  assert.fail(`expected ${code}`);
}

describe("acquire", () => {
  test("boots a stopped AVD headless, marks it and records the session", async () => {
    host.addAvd("Pixel");
    const result = await acquire({ avd: "Pixel" });
    assert.equal(result.serial, "emulator-5554");
    assert.equal(result.adopted, false);
    const launch = host.launches[0].request;
    assert.deepEqual(launch.args, ["-avd", "Pixel", "-port", "5554", "-no-snapshot", "-crash-report-mode", "disabled", "-no-window", "-no-audio"]);
    assert.equal(launch.env.ANDROID_ADB_SERVER_PORT, "5037");
    const saved = record("Pixel") as Record<string, any>;
    assert.equal(saved.state, "ready");
    const emulator = host.emulator("emulator-5554")!;
    assert.equal(saved.session.bootId, emulator.bootId);
    assert.equal(saved.session.process.pid, emulator.process.pid);
    assert.equal(saved.launch.registered, true);
    assert.equal(emulator.marker, result.lease);
    assert.equal(host.isLocked, false);
  });

  test("window and audio options drop their headless flags", async () => {
    host.addAvd("Pixel");
    await acquire({ avd: "Pixel", window: true, audio: true });
    assert.deepEqual(host.launches[0].request.args.slice(4), ["-no-snapshot", "-crash-report-mode", "disabled"]);
  });

  test("caller options outside the allowlist are refused", async () => {
    host.addAvd("Pixel");
    await rejects(acquire({ avd: "Pixel", options: ["-port", "5560"] }), "LEASE_OPTION_REFUSED");
    assert.equal(host.launches.length, 0);
  });

  test("special forms need an explicit request; filters apply", async () => {
    host.addAvd("Watch", { form: "wear", api: 34 });
    host.addAvd("Old", { api: 30 });
    host.addAvd("New", { api: 35, playStore: true });
    assert.equal((await acquire({ api: 35, playStore: true })).avd, "New");
    assert.equal((await acquire({ form: "wear" })).avd, "Watch");
    await rejects(acquire({ api: 99 }), "LEASE_NO_MATCHING_AVD");
  });

  test("a running unleased emulator is never picked automatically, and naming it requires --take-running", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5556);
    await rejects(acquire({}), "LEASE_NONE_AVAILABLE");
    await rejects(acquire({ avd: "Pixel" }), "LEASE_RUNNING_UNLEASED");
    const adopted = await acquire({ avd: "Pixel", takeRunning: true });
    assert.equal(adopted.serial, "emulator-5556");
    assert.equal(adopted.adopted, true);
    assert.equal(host.launches.length, 0);
    assert.equal((record("Pixel") as Record<string, any>).launch, null);
  });

  test("--take-running and --reclaim require --avd", async () => {
    host.addAvd("Pixel");
    await rejects(acquire({ takeRunning: true }), "INVALID_ARGUMENT");
  });

  test("a leased AVD and its aliases are unavailable", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    await acquire({ avd: "Pixel" });
    await rejects(acquire({ avd: "PixelAlias" }), "LEASE_HELD");
    await rejects(acquire({}), "LEASE_NONE_AVAILABLE");
  });

  test("waits for a release", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const sleep = host.sleep.bind(host);
    let waits = 0;
    host.sleep = async (ms) => {
      // The third unlocked poll is when the holder lets go.
      if (!host.locked && ++waits === 3) await engine.release({ lease: first.lease });
      await sleep(ms);
    };
    const second = await acquire({ avd: "Pixel", waitSeconds: 60 });
    assert.equal(waits, 3);
    assert.equal(second.adopted, true);
    assert.notEqual(second.lease, first.lease);
    assert.equal(record("Pixel").id, second.lease);
  });

  test("a wait that ends before the release fails with the holder", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const error = await rejects(acquire({ avd: "Pixel", waitSeconds: 25 }), "LEASE_HELD");
    heldBy(error, first.lease);
    assert.equal(record("Pixel").id, first.lease);
  });

  test("refused emulator options change nothing on restart or reclaim", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const before = record("Pixel");
    await rejects(engine.restart({ lease: lease.lease, options: ["-port", "5560"] }), "LEASE_OPTION_REFUSED");
    assert.deepEqual(host.kills, []);
    assert.deepEqual(record("Pixel"), before);
    writeFileSync(join(root, "leases", "Pixel.json"), JSON.stringify({ ...before, state: "stopping", stoppingSince: "2026-12-01T00:00:00.000Z" }));
    await rejects(acquire({ avd: "Pixel", reclaim: true, options: ["-port", "5560"] }), "LEASE_OPTION_REFUSED");
    assert.deepEqual(host.kills, []);
    assert.equal(record("Pixel").id, lease.lease);
  });

  test("a restart that cannot find the emulator binary leaves the running emulator alone", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const before = record("Pixel");
    host.binaries = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };
    await assert.rejects(engine.restart({ lease: lease.lease }));
    assert.deepEqual(host.kills, []);
    assert.deepEqual(record("Pixel"), before);
  });

  test("recover leaves records of another ADB server alone", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    const idle = await acquire({ avd: "Pixel" });
    await engine.release({ lease: idle.lease });
    await acquire({ avd: "Other", ttlSeconds: 60 });
    await host.sleep(120_000);
    const before = [record("Pixel"), record("Other")];
    host.endpoint = { key: "tcp:127.0.0.1:5038", port: 5038 };
    const listed = host.emulators.map((emulator) => { emulator.listed = false; return emulator; });
    for (const avd of ["Pixel", "Other"]) {
      const error = await rejects(engine.recover({ avd }), "LEASE_ENDPOINT_MISMATCH");
      assert.equal((error.details as { records: Array<{ action: string }> }).records[0].action, "skipped");
    }
    // The same rule for an orphan (its AVD is gone).
    host.avdList = host.avdList.filter((avd) => avd.name !== "Other");
    await rejects(engine.recover({ avd: "Other" }), "LEASE_ENDPOINT_MISMATCH");
    assert.deepEqual([record("Pixel"), record("Other")], before);
    assert.deepEqual([host.signals, host.kills], [[], []]);
    assert.equal(listed.length, 2);
  });

  test("status shows the serial an AVD runs on now, not one its record remembers", async () => {
    host.addAvd("Pixel");
    host.addAvd("Tab");
    const serials = async () => Object.fromEntries((await engine.status()).avds.map((row) => [row.name, [row.state, row.serial]]));
    const lease = await acquire({ avd: "Pixel" });
    assert.deepEqual(await serials(), { Pixel: ["leased", "emulator-5554"], Tab: ["free", null] });
    // A lease keeps showing its serial while ADB does not list the emulator.
    host.emulator("emulator-5554")!.listed = false;
    assert.deepEqual((await serials()).Pixel, ["leased", "emulator-5554"]);
    host.emulator("emulator-5554")!.listed = true;
    await engine.release({ lease: lease.lease });
    assert.deepEqual((await serials()).Pixel, ["idle", "emulator-5554"]);
    host.stopEmulator(host.emulator("emulator-5554")!);
    assert.deepEqual((await serials()).Pixel, ["free", null]);
    host.runEmulator("Tab", 5554);
    host.runEmulator("Pixel", 5556);
    assert.deepEqual(await serials(), { Pixel: ["unleased-running", "emulator-5556"], Tab: ["unleased-running", "emulator-5554"] });
  });

  test("status does not show a lease's serial that another AVD runs on", async () => {
    host.addAvd("Pixel");
    host.addAvd("Tab");
    await acquire({ avd: "Pixel" });
    host.stopEmulator(host.emulator("emulator-5554")!);
    host.runEmulator("Tab", 5554);
    assert.deepEqual((await engine.status()).avds.map((row) => [row.name, row.serial]), [["Pixel", null], ["Tab", "emulator-5554"]]);
  });

  test("a corrupt record with no AVD is listed by status and named by the refusal", async () => {
    const file = join(root, "leases", "Newbie.json");
    writeFileSync(file, "{");
    assert.deepEqual((await engine.status()).orphans, [{ holder: null, recordFiles: [file] }]);
    const error = await rejects(engine.sdkMutation("create", "Newbie", "/sdk/avdmanager", ["create", "avd", "--name", "Newbie"]), "LEASE_CORRUPT_RECORD");
    assert.equal((error.details as { file: string }).file, file);
    rmSync(file); // as the operator would
  });

  test("ports skip leased, running and bound ports", async () => {
    host.addAvd("A");
    host.addAvd("B");
    host.addAvd("C");
    host.runEmulator("C", 5556);
    host.boundPorts.add(5559);
    assert.equal((await acquire({ avd: "A" })).serial, "emulator-5554");
    assert.equal((await acquire({ avd: "B" })).serial, "emulator-5560");
  });

  test("a requested port must be free", async () => {
    host.addAvd("A");
    host.boundPorts.add(5570);
    await rejects(acquire({ avd: "A", port: 5570 }), "LEASE_PORT_BUSY");
    assert.equal((await acquire({ avd: "A", port: 5572 })).serial, "emulator-5572");
  });

  test("an unidentifiable device blocks allocation", async () => {
    host.addAvd("A");
    host.adbFails = true;
    await rejects(acquire({ avd: "A" }), "ADB_QUERY_FAILED");
    assert.equal(records().length, 0);
  });

  test("an exec failure removes the new lease and frees the port", async () => {
    host.addAvd("A");
    host.nextLaunch = { execFails: true };
    await rejects(acquire({ avd: "A" }), "EMULATOR_START_FAILED");
    assert.equal(records().length, 0);
  });
});

describe("stale leases", () => {
  test("an expired lease still blocks until reclaimed, and reclaiming a running emulator needs --take-running", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.advance(120_000);
    await rejects(acquire({ avd: "Pixel" }), "LEASE_HELD");
    await rejects(acquire({ avd: "Pixel", reclaim: true }), "LEASE_RUNNING_UNLEASED");
    const taken = await acquire({ avd: "Pixel", reclaim: true, takeRunning: true });
    assert.equal(taken.reclaimed, first.lease);
    assert.equal(taken.serial, first.serial);
  });

  test("a live lease cannot be reclaimed", async () => {
    host.addAvd("Pixel");
    await acquire({ avd: "Pixel" });
    await rejects(acquire({ avd: "Pixel", reclaim: true, takeRunning: true }), "LEASE_HELD");
  });

  test("a deleted local worktree makes a lease stale", async () => {
    host.addAvd("Pixel");
    host.existingPaths.add("/work/tree");
    await acquire({ avd: "Pixel", owner: { worktree: "/work/tree", host: "test-mac" } });
    host.existingPaths.clear();
    const status = await engine.status();
    assert.equal(status.avds[0].state, "stale");
    assert.equal(status.avds[0].holder?.staleReason, "owner worktree deleted");
  });

  test("renew revives an expired lease", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.advance(120_000);
    await rejects(engine.check({ lease: first.lease }), "LEASE_EXPIRED");
    await engine.renew({ lease: first.lease, ttlSeconds: 600 });
    assert.equal((await engine.check({ lease: first.lease })).serial, first.serial);
  });

  test("a stopped stale lease is reclaimed by booting after the gone barrier", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.stopEmulator(host.emulator(first.serial)!);
    host.advance(120_000);
    const second = await acquire({ avd: "Pixel", reclaim: true });
    assert.equal(second.reclaimed, first.lease);
    assert.equal(host.launches.length, 2);
  });

  test("a corrupt record blocks its AVD and its aliases", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    corruptExpected = true;
    writeFileSync(join(root, "leases", "Pixel.json"), "{not json");
    await rejects(acquire({ avd: "PixelAlias" }), "LEASE_CORRUPT_RECORD");
    assert.equal((await engine.status()).avds[0].state, "corrupt");
  });

  test("a stopping lease cannot be reclaimed until it is stuck, then F finishes it", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const emulator = host.emulator(first.serial)!;
    emulator.survivesKill = true;
    await rejects(engine.release({ lease: first.lease, stop: true }), "LEASE_NOT_GONE");
    assert.equal(record("Pixel").state, "stopping");
    await rejects(acquire({ avd: "Pixel", reclaim: true }), "LEASE_HELD");
    host.advance(6 * 60_000);
    emulator.survivesKill = false;
    const second = await acquire({ avd: "Pixel", reclaim: true });
    assert.notEqual(second.lease, first.lease);
  });
});

describe("release and handoff", () => {
  test("release clears the marker and idles the boot; the next acquire hands off the same boot", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const emulator = host.emulator(first.serial)!;
    assert.deepEqual(await engine.release({ lease: first.lease }), { released: first.lease, avd: "Pixel", stopped: false });
    assert.equal(emulator.marker, null);
    assert.equal(record("Pixel").kind, "idle");
    const second = await acquire({});
    assert.equal(second.adopted, true);
    assert.equal(second.serial, first.serial);
    assert.equal(host.launches.length, 1);
    assert.equal(emulator.marker, second.lease);
  });

  test("release --stop stops the boot and removes the record", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    assert.equal((await engine.release({ lease: first.lease, stop: true })).stopped, true);
    assert.equal(records().length, 0);
    assert.deepEqual(host.kills, [first.serial]);
  });

  test("an emulator that lingers offline after the kill passes the barrier once it exits", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.killLingerMs = 5_000;
    assert.equal((await engine.release({ lease: first.lease, stop: true })).stopped, true);
    assert.equal(records().length, 0);
  });

  test("an offline emulator is identified through its console and still counts as running", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5556).offline = true;
    await rejects(acquire({ avd: "Pixel" }), "LEASE_RUNNING_UNLEASED");
    // Taking it needs a guest read, which an offline guest cannot give.
    await rejects(acquire({ avd: "Pixel", takeRunning: true }), "LEASE_BOOT_UNCONFIRMED");
    assert.equal(host.launches.length, 0);
    assert.equal(record("Pixel").state, "failed");
  });

  test("an idle record does not hand out a different boot", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    host.emulator(first.serial)!.bootId = host.newBootId();
    await rejects(acquire({ avd: "Pixel" }), "LEASE_RUNNING_UNLEASED");
  });

  test("a snapshot restore of the same boot in another process is not ours", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const old = host.emulator(first.serial)!;
    host.stopEmulator(old);
    const replacement = host.runEmulator("Pixel", 5554);
    replacement.bootId = old.bootId;
    replacement.marker = first.lease;
    await rejects(engine.check({ lease: first.lease }), "LEASE_WRONG_DEVICE");
    assert.equal((await engine.release({ lease: first.lease, stop: true })).stopped, false);
    assert.ok(host.emulator("emulator-5554"), "the replacement keeps running");
  });

  test("release of a rebooted lease discards ownership and leaves the emulator", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.emulator(first.serial)!.bootId = host.newBootId();
    assert.equal((await engine.release({ lease: first.lease })).stopped, false);
    assert.equal(records().length, 0);
    assert.ok(host.emulator(first.serial));
  });

  test("release keeps the lease when ADB fails", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.adbFails = true;
    await rejects(engine.release({ lease: first.lease }), "ADB_QUERY_FAILED");
    assert.equal(record("Pixel").state, "ready");
  });

  test("release of a superseded lease is refused", async () => {
    host.addAvd("Pixel");
    await rejects(engine.release({ lease: "deadbeef" }), "LEASE_NOT_FOUND");
  });

  for (const hang of ["guest", "offline"] as const) {
    test(`a hung guest (${hang}) on an adopted lease is still stopped by release --stop`, async () => {
      host.addAvd("Pixel");
      host.runEmulator("Pixel", 5556);
      const lease = await acquire({ avd: "Pixel", takeRunning: true });
      hangGuest(lease.serial, hang);
      await rejects(engine.release({ lease: lease.lease }), "LEASE_BOOT_UNCONFIRMED");
      assert.equal((await engine.release({ lease: lease.lease, stop: true })).stopped, true);
      assert.deepEqual(host.kills, ["emulator-5556"]);
      assert.equal(records().length, 0);
    });

    test(`a hung guest (${hang}) on a launched lease is stopped by release --stop`, async () => {
      host.addAvd("Pixel");
      const lease = await acquire({ avd: "Pixel" });
      hangGuest(lease.serial, hang);
      assert.equal((await engine.release({ lease: lease.lease, stop: true })).stopped, true);
      assert.deepEqual(host.kills, [lease.serial]);
      assert.equal(records().length, 0);
    });

    test(`check of a hung guest (${hang}) cannot tell`, async () => {
      host.addAvd("Pixel");
      const lease = await acquire({ avd: "Pixel" });
      hangGuest(lease.serial, hang);
      const error = await rejects(engine.check({ lease: lease.lease, serial: lease.serial }), "LEASE_BOOT_UNCONFIRMED");
      assert.equal((error.details as { lease: string }).lease, lease.lease);
      assert.ok(errorHint(error as { code: string })!.includes(`lease restart --lease ${lease.lease}`));
      assert.equal((await engine.restart({ lease: lease.lease })).lease, lease.lease);
      await engine.check({ lease: lease.lease });
    });

    test(`recover stops an idle emulator whose guest is hung (${hang})`, async () => {
      host.addAvd("Pixel");
      const lease = await acquire({ avd: "Pixel" });
      await engine.release({ lease: lease.lease });
      hangGuest(lease.serial, hang);
      const result = await engine.recover({ avd: "Pixel" });
      assert.deepEqual(result.records.map((r) => r.action), ["stopped"]);
      assert.deepEqual(host.kills, [lease.serial]);
      assert.equal(records().length, 0);
    });
  }

  test("an interrupted handoff is completed by reconcile R0", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    const idle = record("Pixel");
    const successor = { ...structuredClone(record("Pixel")), kind: "lease", id: "0badf00d", avd: "PixelAlias", state: "booting", owner: { label: null, worktree: null, host: "test-mac" }, purpose: "x", acquiredAt: idle.createdAt, expiresAt: "2030-01-01T00:00:00.000Z", pinned: false, replaces: idle.id, launch: null, session: null, expected: (idle as Record<string, unknown>).session } as Record<string, unknown>;
    delete successor.releasedBy;
    writeFileSync(join(root, "leases", "PixelAlias.json"), JSON.stringify(successor));
    assert.equal(store.read().records.length, 2);
    await rejects(acquire({ avd: "Pixel" }), "LEASE_HELD");
    assert.deepEqual(records().map((r) => r.id), ["0badf00d"]);
  });
});

describe("restart", () => {
  test("restart keeps the lease and its serial", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const restarted = await engine.restart({ lease: first.lease });
    assert.equal(restarted.lease, first.lease);
    assert.equal(restarted.serial, first.serial);
    assert.equal(host.launches.length, 2);
    assert.notEqual((record("Pixel") as Record<string, any>).launch.id, first.launch!.id);
  });

  test("restart of a taken emulator keeps its serial", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5560);
    const lease = await acquire({ avd: "Pixel", takeRunning: true });
    assert.equal((await engine.restart({ lease: lease.lease })).serial, "emulator-5560");
  });

  test("restart leaves a replacement alone", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.stopEmulator(host.emulator(first.serial)!);
    host.runEmulator("Pixel", 5554);
    await rejects(engine.restart({ lease: first.lease }), "LEASE_WRONG_DEVICE");
    assert.equal(host.launches.length, 1);
  });

  test("a pinned restart refuses to move", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", port: 5570 });
    host.emulator(first.serial)!.survivesKill = false;
    host.boundPorts.add(5571);
    await rejects(engine.restart({ lease: first.lease }), "LEASE_PORT_BUSY");
    assert.equal(record("Pixel").kind, "lease");
  });

  test("a failed relaunch keeps the lease as failed", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.nextLaunch = { execFails: true };
    await rejects(engine.restart({ lease: first.lease }), "EMULATOR_START_FAILED");
    assert.equal(record("Pixel").state, "failed");
  });

  test("restart of an expired lease is refused", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.advance(120_000);
    await rejects(engine.restart({ lease: first.lease }), "LEASE_EXPIRED");
  });
});

describe("check", () => {
  test("passes for the holder and returns expiry", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const checked = await engine.check({ lease: first.lease, serial: first.serial, avds: ["Pixel"] });
    assert.equal(checked.serial, first.serial);
    assert.ok(checked.expiresInSeconds > 0);
  });

  test("rejects a wrong serial, a marker mismatch and a reboot", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    await rejects(engine.check({ lease: first.lease, serial: "emulator-5556" }), "LEASE_WRONG_DEVICE");
    await rejects(engine.check({ lease: first.lease, avds: ["Other"] }), "LEASE_WRONG_DEVICE");
    host.emulator(first.serial)!.marker = "ffffffff";
    await rejects(engine.check({ lease: first.lease }), "LEASE_MARKER_MISMATCH");
    host.emulator(first.serial)!.marker = first.lease;
    host.emulator(first.serial)!.bootId = host.newBootId();
    await rejects(engine.check({ lease: first.lease }), "LEASE_REBOOTED");
  });

  test("refuses another ADB endpoint", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.endpoint = { key: "tcp:127.0.0.1:5038", port: 5038 };
    await rejects(engine.check({ lease: first.lease }), "LEASE_ENDPOINT_MISMATCH");
    await rejects(engine.release({ lease: first.lease }), "LEASE_ENDPOINT_MISMATCH");
    await engine.renew({ lease: first.lease });
  });
});

describe("boot timeout and recover", () => {
  test("a boot that registers but never completes is stopped and the lease removed", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { bootAfterMs: null };
    const error = await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.equal(records().length, 0);
    const details = error.details as { leaseKept: boolean; log: string };
    assert.deepEqual([details.leaseKept, details.log.includes("Pixel")], [false, true]);
    assert.deepEqual(host.kills, ["emulator-5554"]);
    assert.equal(host.signals.length, 0);
  });

  test("a launch that never registers is kept as failed and only recover signals it", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: null };
    const error = await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.deepEqual([(error.details as Record<string, unknown>).recover, (error.details as Record<string, unknown>).leaseKept], [true, true]);
    assert.equal(record("Pixel").state, "failed");
    assert.equal(host.signals.length, 0);
    await rejects(acquire({ avd: "Pixel", reclaim: true }), "LEASE_NOT_GONE");
    const recovered = await engine.recover({ avd: "Pixel" });
    assert.equal(recovered.records[0].action, "stopped");
    assert.deepEqual(recovered.records[0].signaled, ["SIGTERM"]);
    assert.equal(records().length, 0);
  });

  test("recover refuses a live lease and a fresh ordinary start", async () => {
    host.addAvd("Pixel");
    await acquire({ avd: "Pixel" });
    const error = await rejects(engine.recover({ avd: "Pixel" }), "LEASE_HELD");
    assert.equal(((error.details as Record<string, unknown>).records as Array<{ action: string }>)[0].action, "skipped");
    // An ordinary start still inside its deadline, whose emulator has not registered.
    host.addAvd("Plain");
    host.nextLaunch = { registerAfterMs: null };
    const sleep = host.sleep.bind(host);
    let checked = false;
    host.sleep = async (ms) => {
      if (!host.locked && !checked) {
        checked = true;
        const before = record("Plain");
        const refused = await rejects(engine.recover({ avd: "Plain" }), "LEASE_RESERVED");
        assert.equal(((refused.details as Record<string, unknown>).records as Array<{ action: string }>)[0].action, "skipped");
        assert.deepEqual(record("Plain"), before);
        assert.deepEqual(host.signals, []);
      }
      await sleep(ms);
    };
    await rejects(engine.startOrdinary({ name: "Plain", bootTimeoutSeconds: 30 }), "EMULATOR_START_FAILED");
    assert.ok(checked);
  });

  test("recover does not signal a reused PID", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: null };
    await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    const saved = record("Pixel") as Record<string, any>;
    // The launcher exits and an unrelated process reuses its PID with another start time.
    const launcher = host.processes.find((p) => p.pid === saved.launch.pid)!;
    launcher.startUsec += 1;
    host.processes = host.processes.filter((p) => p.pgid !== saved.launch.pgid || p.pid === launcher.pid);
    host.emulators = [];
    launcher.pgid = 4242;
    await engine.recover({ avd: "Pixel" });
    assert.equal(host.signals.length, 0);
    assert.equal(records().length, 0);
  });
});

describe("registration and hung emulators", () => {
  test("recover escalates to identity-verified signals when a registered launch ignores the console kill", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.emulator(first.serial)!.survivesKill = true;
    await rejects(engine.release({ lease: first.lease, stop: true }), "LEASE_NOT_GONE");
    host.advance(6 * 60_000);
    const recovered = await engine.recover({ avd: "Pixel" });
    assert.deepEqual(recovered.records[0].signaled, ["SIGTERM"]);
    assert.equal(records().length, 0);
  });

  test("a later section records a registration its starter never saw, so a clean stop needs no allowlist", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    const saved = record("Pixel") as Record<string, any>;
    saved.launch.registered = false;
    writeFileSync(join(root, "leases", "Pixel.json"), JSON.stringify(saved));
    assert.equal((await engine.release({ lease: first.lease, stop: true })).stopped, true);
    assert.equal(records().length, 0);
  });

  test("a refused reclaim records the registration it found, so the AVD is usable once its emulator exits", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    // The starter died during the boot, before any section saw the registration.
    const { session: _s, ...rest } = record("Pixel") as Record<string, any>;
    void _s;
    writeFileSync(join(root, "leases", "Pixel.json"), JSON.stringify({ ...rest, state: "booting", session: null, expected: null, launch: { ...rest.launch, registered: false } }));
    await host.sleep(120_000);
    await rejects(acquire({ avd: "Pixel", reclaim: true }), "LEASE_RUNNING_UNLEASED");
    assert.equal((record("Pixel") as Record<string, any>).launch.registered, true);
    host.stopEmulator(host.emulator(first.serial)!);
    assert.equal((await acquire({ avd: "Pixel", reclaim: true })).reclaimed, first.lease);
  });

  for (const how of ["guest", "offline"] as const) {
    test(`reclaiming a stale lease keeps its record while the device cannot be read (${how})`, async () => {
      host.addAvd("Pixel");
      const first = await acquire({ avd: "Pixel", ttlSeconds: 60 });
      await host.sleep(120_000);
      hangGuest(first.serial, how);
      const before = record("Pixel");
      for (const takeRunning of [false, true]) {
        await rejects(acquire({ avd: "Pixel", reclaim: true, takeRunning }), "ADB_QUERY_FAILED");
        assert.deepEqual(record("Pixel"), before);
      }
      // The kept session and launch are what recover needs to stop the hung emulator.
      const recovered = await engine.recover({ avd: "Pixel" });
      assert.equal(recovered.records[0].action, "stopped");
      assert.equal(host.emulator(first.serial), undefined);
    });
  }

  test("a settings write that cannot read the device says so, and the target stays good", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const emulator = host.emulator(lease.serial)!;
    const target = await engine.pinTarget({ lease: lease.lease });
    const write = () => engine.writeDeviceSetting(target, { namespace: "global", key: "k", value: "1" });
    for (const [fault, repair] of [
      [() => { host.adbFails = true; }, () => { host.adbFails = false; }],
      [() => { emulator.guestOk = false; }, () => { emulator.guestOk = true; }],
    ]) {
      fault();
      const error = await rejects(write(), "ADB_QUERY_FAILED");
      assert.equal((error.details as Record<string, unknown> | undefined)?.mayHaveApplied, undefined, "nothing was sent");
      assert.deepEqual(emulator.settings, {});
      repair();
    }
    await write();
    assert.equal(emulator.settings["global/k"], "1");
    emulator.bootId = host.newBootId();
    await rejects(write(), "LEASE_TARGET_CHANGED");
  });

  test("starting an idle AVD that rebooted since its release puts it in unleased use", async () => {
    host.addAvd("Pixel");
    const { lease, serial } = await acquire({ avd: "Pixel" });
    await engine.release({ lease });
    host.emulator(serial)!.bootId = host.newBootId();
    const started = await engine.startOrdinary({ name: "Pixel" });
    assert.deepEqual([started.serial, started.started], [serial, false]);
    assert.deepEqual(records(), []);
    await engine.pinTarget({ serial });
  });

  test("an ADB outage over a registered launch changes nothing", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.emulator(first.serial)!.listed = false;
    await rejects(engine.release({ lease: first.lease }), "ADB_QUERY_FAILED");
    assert.equal(record("Pixel").state, "ready");
    assert.equal(host.signals.length, 0);
  });
});

describe("round 6", () => {
  test("reconcile never waits for the barrier under the lock", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    const emulator = host.runEmulator("Pixel", 5562);
    emulator.survivesKill = true;
    await rejects(engine.stopOrdinary({ serial: "emulator-5562" }), "LEASE_NOT_GONE");
    const start = host.now();
    assert.equal((await acquire({ api: 35 })).avd, "Other");
    assert.ok(host.now() - start < 30_000, `waited ${host.now() - start} ms`);
  });

  test("an emulator not running the predicted QEMU binary is never taken as our registration", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { bootAfterMs: null };
    const pending = acquire({ avd: "Pixel", bootTimeoutSeconds: 30 });
    // Swap the serving process's executable before it registers: not our launch's QEMU.
    host.at(1_000, () => { const e = host.emulator("emulator-5554")!; e.process.path = "/other/qemu"; });
    await rejects(pending, "EMULATOR_BOOT_TIMEOUT");
    assert.equal(record("Pixel").state, "failed");
    assert.equal(host.kills.length, 0);
  });

  test("restart of a launch that never registered marks it failed so recover can act", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.stopEmulator(host.emulator(first.serial)!);
    const saved = record("Pixel") as Record<string, any>;
    const launcher = host.spawnProcess("/sdk/emulator/emulator -avd Pixel", "/sdk/emulator/emulator");
    Object.assign(saved.launch, { pid: launcher.pid, pgid: launcher.pgid, startSec: launcher.startSec, startUsec: launcher.startUsec, registered: false });
    writeFileSync(join(root, "leases", "Pixel.json"), JSON.stringify(saved));
    await rejects(engine.restart({ lease: first.lease }), "LEASE_NOT_GONE");
    assert.equal(record("Pixel").state, "failed");
    assert.equal((await engine.recover({ avd: "Pixel" })).recovered, true);
  });

  test("recover succeeds when reconcile already cleared the records", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    host.stopEmulator(host.emulator(first.serial)!);
    const result = await engine.recover({ avd: "Pixel" });
    assert.deepEqual(result.records.map((r) => r.action), ["removed"]);
    await rejects(engine.recover({ avd: "Pixel" }), "LEASE_NOT_FOUND");
  });
});

describe("round 7", () => {
  test("a stop of a hung guest whose kill did not land is finished later by process match", async () => {
    host.addAvd("Pixel");
    const emulator = host.runEmulator("Pixel", 5562);
    emulator.guestOk = false;
    emulator.survivesKill = true;
    await rejects(engine.stopOrdinary({ serial: "emulator-5562" }), "LEASE_NOT_GONE");
    const saved = record("Pixel") as Record<string, any>;
    assert.equal(saved.session.bootId, null);
    assert.equal(saved.session.process.pid, emulator.process.pid);
    emulator.survivesKill = false;
    const started = await engine.startOrdinary({ name: "Pixel" });
    assert.equal(started.started, true);
    assert.equal(host.kills.filter((k) => k === "emulator-5562").length, 2);
  });

  test("a guarded stop refuses before writing when the serving process cannot be identified", async () => {
    host.addAvd("Pixel");
    const emulator = host.runEmulator("Pixel", 5562);
    host.kill(emulator.process.pid);
    await rejects(engine.stopOrdinary({ serial: "emulator-5562" }), "ADB_QUERY_FAILED");
    assert.equal(records().length, 0);
    assert.equal(host.kills.length, 0);
  });
});

describe("maintenance and conflicts", () => {
  test("maintenance blocks new leases but lets holders check and release", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    const first = await acquire({ avd: "Pixel" });
    await engine.maintenance("on");
    await rejects(acquire({ avd: "Other" }), "LEASE_MAINTENANCE");
    await engine.check({ lease: first.lease });
    await engine.release({ lease: first.lease, stop: true });
    await rejects(engine.maintenance("on", true).then(() => engine.maintenance("off")).then(() => acquire({ avd: "Other" })).then(() => engine.maintenance("on", true)), "LEASE_NOT_EMPTY");
  });

  test("two records for one directory block it", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    const first = await acquire({ avd: "Pixel" });
    const copy = { ...record("Pixel"), avd: "PixelAlias", id: "0123abcd" };
    writeFileSync(join(root, "leases", "PixelAlias.json"), JSON.stringify(copy));
    await rejects(engine.release({ lease: first.lease }), "LEASE_CONFLICTING_RECORDS");
    await engine.renew({ lease: first.lease });
  });
});

describe("guarded ordinary commands", () => {
  test("start registers, removes its reservation and returns a handle; a second start returns the same serial", async () => {
    host.addAvd("Pixel");
    const started = await engine.startOrdinary({ name: "Pixel" });
    assert.equal(started.started, true);
    assert.deepEqual(host.launches[0].request.args.slice(4), ["-no-snapshot-load", "-no-boot-anim", "-crash-report-mode", "disabled"]);
    assert.equal(records().length, 0);
    const again = await engine.startOrdinary({ name: "Pixel" });
    assert.deepEqual([again.serial, again.started], [started.serial, false]);
    const target = await engine.pinTarget({ handle: started.handle! });
    await engine.writeDeviceSetting(target, { namespace: "global", key: "stay_on_while_plugged_in", value: "7" });
    assert.equal(host.emulator(started.serial)!.settings["global/stay_on_while_plugged_in"], "7");
  });

  test("start refuses a leased AVD and stop refuses a leased serial", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    await rejects(engine.startOrdinary({ name: "Pixel" }), "LEASE_HELD");
    await rejects(engine.stopOrdinary({ serial: lease.serial }), "LEASE_HELD");
    await rejects(engine.stopOrdinary({ serial: "emulator-5556", lease: lease.lease }), "LEASE_WRONG_DEVICE");
    assert.equal((await engine.stopOrdinary({ serial: lease.serial, lease: lease.lease })).stopped, true);
  });

  test("start --lease returns the running leased serial and refuses --mode", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const started = await engine.startOrdinary({ name: "Pixel", lease: lease.lease });
    assert.deepEqual([started.serial, started.started], [lease.serial, false]);
    await rejects(engine.startOrdinary({ name: "Pixel", lease: lease.lease, mode: "wipe" }), "LEASE_OPTION_REFUSED");
  });

  test("stop stops an emulator started by another tool, without -port in its arguments", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5562);
    assert.equal((await engine.stopOrdinary({ serial: "emulator-5562" })).stopped, true);
    assert.equal(records().length, 0);
  });

  test("a stop that does not finish keeps ordinary/stopping, which blocks starts until it is gone", async () => {
    host.addAvd("Pixel");
    const emulator = host.runEmulator("Pixel", 5562);
    emulator.survivesKill = true;
    await rejects(engine.stopOrdinary({ serial: "emulator-5562" }), "LEASE_NOT_GONE");
    assert.equal(record("Pixel").state, "stopping");
    await rejects(engine.startOrdinary({ name: "Pixel" }), "LEASE_RESERVED");
    emulator.survivesKill = false;
    const started = await engine.startOrdinary({ name: "Pixel" });
    assert.equal(started.started, true);
  });

  test("SDK mutations refuse a running or leased AVD and leave no record", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5556);
    await rejects(engine.sdkMutation("delete", "Pixel", "/sdk/avdmanager", ["delete", "avd", "--name", "Pixel"]), "EMULATOR_ALREADY_RUNNING");
    host.emulators = [];
    host.processes = [];
    await engine.sdkMutation("delete", "Pixel", "/sdk/avdmanager", ["delete", "avd", "--name", "Pixel"]);
    assert.equal(readdirSync(join(root, "leases")).length, 0);
    const lease = await acquire({ avd: "Pixel" });
    for (const operation of ["delete", "replace"] as const) {
      const error = await rejects(engine.sdkMutation(operation, "Pixel", "/sdk/avdmanager", [operation]), "LEASE_HELD");
      heldBy(error, lease.lease);
    }
    assert.equal(record("Pixel").id, lease.lease);
  });
});

describe("engine review round 1", () => {
  test("recover stops a running idle emulator", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    assert.equal(record("Pixel").kind, "idle");
    const result = await engine.recover({ avd: "Pixel" });
    assert.deepEqual(result.records.map((r) => r.action), ["stopped"]);
    assert.deepEqual(host.kills, [first.serial]);
    assert.equal(records().length, 0);
  });

  test("a restart whose boot never completes and whose stop is not confirmed leaves a valid record", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.nextLaunch = { bootAfterMs: null };
    host.at(10_000, () => { host.killLingerMs = 120_000; });
    await rejects(engine.restart({ lease: first.lease, bootTimeoutSeconds: 30 }), "LEASE_NOT_GONE");
    assert.equal(record("Pixel").state, "stopping");
  });

  test("a guarded start whose reservation another section removed still succeeds once registered", async () => {
    host.addAvd("Pixel");
    // Another operation's reconcile (R1) removes the registered reservation mid-wait.
    const t0 = host.now();
    host.nextLaunch = { registerAfterMs: 2_500 };
    host.at(2_600, () => rmSync(join(root, "leases", "Pixel.json")));
    const started = await engine.startOrdinary({ name: "Pixel", bootTimeoutSeconds: 180 });
    assert.equal(started.started, true);
    assert.ok(host.now() - t0 < 60_000, `waited ${host.now() - t0} ms`);
  });

  test("an SDK command whose helper never reports leaves no record", async () => {
    host.addAvd("Pixel");
    host.sdkHelperFails = true;
    await rejects(engine.sdkMutation("delete", "Pixel", "/sdk/avdmanager", ["delete", "avd", "-n", "Pixel"]), "LEASE_HELPER_UNAVAILABLE");
    assert.equal(records().length, 0);
  });

  test("an SDK command that leaves inconsistent AVD files keeps its record for recover", async () => {
    host.addAvd("Pixel");
    engine = new LeaseEngine({ host, store, containment: new ContainmentAllowlist([]), avdHome: "/avds", sdkFilesConsistent: async () => false });
    await rejects(engine.sdkMutation("delete", "Pixel", "/sdk/avdmanager", ["delete", "avd", "-n", "Pixel"]), "LEASE_NOT_GONE");
    const saved = record("Pixel") as Record<string, any>;
    assert.equal(saved.kind, "sdk");
    assert.deepEqual([saved.helper.pid, saved.child.pid, saved.pgid], [77, 78, 77]);
  });

  test("an unreadable guest is unconfirmed during check and on handoff, never another lease's", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.emulator(first.serial)!.guestOk = false;
    await rejects(engine.check({ lease: first.lease, serial: first.serial }), "LEASE_BOOT_UNCONFIRMED");
    host.emulator(first.serial)!.guestOk = true;
    await engine.release({ lease: first.lease });
    host.emulator(first.serial)!.guestOk = false;
    await rejects(acquire({ avd: "Pixel" }), "LEASE_BOOT_UNCONFIRMED");
  });

  test("a timed-out settings write may have applied; a timed-out SDK command fails after the file check", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    const started = await engine.startOrdinary({ name: "Pixel" });
    const target = await engine.pinTarget({ handle: started.handle! });
    host.heldTimesOut = true;
    const error = await rejects(engine.writeDeviceSetting(target, { namespace: "global", key: "k", value: "1" }), "ADB_QUERY_FAILED");
    assert.equal((error.details as Record<string, unknown>).mayHaveApplied, true);
    await rejects(engine.sdkMutation("delete", "Other", "/sdk/avdmanager", ["delete", "avd", "-n", "Other"]), "LEASE_COMMAND_TIMEOUT");
    assert.equal(records().length, 0);
  });

  test("a settings write cut off before the guest's exit status may have applied", async () => {
    host.addAvd("Pixel");
    const started = await engine.startOrdinary({ name: "Pixel" });
    const target = await engine.pinTarget({ handle: started.handle! });
    host.heldCutOff = true;
    const error = await rejects(engine.writeDeviceSetting(target, { namespace: "global", key: "k", value: "1" }), "ADB_QUERY_FAILED");
    assert.equal((error.details as Record<string, unknown>).mayHaveApplied, true);
  });

  test("a failing procinfo is an ADB query failure: recover reports the record kept", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: null };
    await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    host.procinfoFails = true;
    const error = await rejects(engine.recover({ avd: "Pixel" }), "ADB_QUERY_FAILED");
    const reported = (error.details as { records?: { id: string; action: string; code?: string }[] }).records ?? [];
    assert.deepEqual(reported.map((r) => [r.id, r.action, r.code]), [[record("Pixel").id, "kept", "ADB_QUERY_FAILED"]]);
    assert.equal(records().length, 1);
  });

  test("a guarded start whose registration timeout cannot tell keeps the reservation as failed", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: null };
    host.at(29_000, () => { host.adbFails = true; });
    const error = await rejects(engine.startOrdinary({ name: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_START_FAILED");
    assert.equal((error.details as Record<string, unknown>).recover, true);
    host.adbFails = false;
    assert.equal(record("Pixel").state, "failed");
  });

  test("a stale lease whose registered launch is alive but not listed right now cannot tell", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.advance(120_000);
    host.emulator(lease.serial)!.listed = false;
    await rejects(acquire({ avd: "Pixel", reclaim: true, takeRunning: true }), "ADB_QUERY_FAILED");
  });

  test("a launch helper that fails before identifying the launcher leaves no record", async () => {
    host.addAvd("Pixel");
    host.launchHelperFails = true;
    await rejects(acquire({ avd: "Pixel" }), "LEASE_HELPER_UNAVAILABLE");
    assert.equal(records().length, 0);
  });

  test("recover clears orphans: records filed under a name no AVD defines", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    await engine.release({ lease: lease.lease, stop: true });
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    host.stopEmulator(host.emulator(first.serial)!);
    host.avdList = [];
    const result = await engine.recover({ avd: "Pixel" });
    assert.deepEqual(result.records.map((r) => r.action), ["removed"]);
    assert.equal(records().length, 0);
  });

  test("recover keeps an orphan whose emulator still runs", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    host.avdList = [];
    await rejects(engine.recover({ avd: "Pixel" }), "LEASE_NOT_GONE");
    assert.equal(records().length, 1);
  });

  test("an emulator whose AVD this host does not define is neither stopped nor pinned", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    // Another agent's view: the AVD comes from an AVD home this process does not use.
    host.avdList = [];
    await rejects(engine.stopOrdinary({ serial: lease.serial }), "EMULATOR_UNKNOWN_AVD");
    await rejects(engine.pinTarget({ serial: lease.serial }), "EMULATOR_UNKNOWN_AVD");
    assert.deepEqual(host.kills, []);
  });

  test("a serial pin refuses when an orphan record carries that serial", async () => {
    host.addAvd("Gone");
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Gone", port: 5556 });
    // Gone's emulator stops and its AVD is deleted; its lease record stays as an orphan.
    host.stopEmulator(host.emulator(lease.serial)!);
    host.avdList = host.avdList.filter((a) => a.name !== "Gone");
    // An outside tool then runs Pixel on the same serial.
    host.runEmulator("Pixel", 5556);
    await rejects(engine.pinTarget({ serial: "emulator-5556" }), "LEASE_TARGET_CHANGED");
  });

  test("an SDK writer whose helper and child are gone is gone, even if its group ID was reused", async () => {
    host.addAvd("Pixel");
    // Node died during a guarded delete; the helper finished. An unrelated process then
    // took the child's old PID and leads its own group with that ID.
    const reused = host.spawnProcess("/usr/libexec/somedaemon", "/usr/libexec/somedaemon");
    const now = new Date(host.now()).toISOString();
    writeFileSync(join(root, "leases", "Pixel.json"), JSON.stringify({
      schema: 2, kind: "sdk", id: "res-0000abcd", avd: "Pixel", path: "/avds/Pixel.avd", state: "writing", endpoint: "tcp:127.0.0.1:5037",
      note: null, createdAt: now, updatedAt: now, operation: "delete", name: "Pixel",
      helper: { pid: 999_001, startSec: 1, startUsec: 1 }, child: { pid: reused.pid, startSec: reused.startSec - 5, startUsec: 1 }, pgid: reused.pgid,
      hostBoot: await host.hostBoot(),
    }));
    const lease = await acquire({ avd: "Pixel" });
    assert.equal(lease.avd, "Pixel");
  });

  test("an orphan whose launch survives recover's signals is kept as stopping", async () => {
    host.addAvd("Gone");
    host.nextLaunch = { registerAfterMs: null };
    await rejects(acquire({ avd: "Gone", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    host.avdList = [];
    host.signalsIgnored = true;
    await rejects(engine.recover({ avd: "Gone" }), "LEASE_NOT_GONE");
    assert.equal(record("Gone").state, "stopping");
    assert.ok(host.signals.length > 0);
  });

  test("an SDK command whose group still has members after hold exits keeps its record", async () => {
    host.addAvd("Pixel");
    host.sdkGroupSurvivors = 1;
    const error = await rejects(engine.sdkMutation("delete", "Pixel", "/sdk/avdmanager", ["delete", "avd", "-n", "Pixel"]), "LEASE_NOT_GONE");
    assert.deepEqual([(error.details as { recover: boolean }).recover, (error.details as { groupSurvivors: number }).groupSurvivors], [true, 1]);
    assert.equal(record("Pixel").kind, "sdk");
  });

  test("a Node system error from the guest shell is an ADB query failure, never a raw code", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    host.shellSystemError = "ECONNREFUSED";
    for (const call of [() => engine.check({ lease: lease.lease }), () => engine.release({ lease: lease.lease })]) {
      const error = await call().then(() => null, (e: { code: string }) => e);
      assert.ok(error && ["ADB_QUERY_FAILED", "LEASE_BOOT_UNCONFIRMED"].includes(error.code), JSON.stringify(error));
    }
  });

  test("the AVD list that justifies a mutation is read inside the lock section", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    await engine.release({ lease: lease.lease, stop: true });
    await engine.status();
    assert.equal(host.avdReadsUnlocked, 0);
  });

  test("releasing or restarting a lease that reconcile removed reports LEASE_NOT_FOUND", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    const old = await acquire({ avd: "Pixel" });
    const stale = { ...record("Pixel"), state: "failed" } as Record<string, unknown>;
    // A successor under the alias names the old lease in `replaces` but was interrupted
    // before removing it; reconcile (R0) removes the old record.
    const successor = { ...structuredClone(stale), id: "0badf00d", avd: "PixelAlias", state: "booting", replaces: old.lease, launch: null, session: null, expected: stale.session } as Record<string, unknown>;
    for (const call of [() => engine.release({ lease: old.lease }), () => engine.restart({ lease: old.lease })]) {
      writeFileSync(join(root, "leases", "PixelAlias.json"), JSON.stringify(successor));
      writeFileSync(join(root, "leases", "Pixel.json"), JSON.stringify(stale));
      await rejects(call(), "LEASE_NOT_FOUND");
    }
  });

  test("an SDK command for a name with no AVD refuses a corrupt record filed under it and keeps it", async () => {
    writeFileSync(join(root, "leases", "Newbie.json"), "{not json");
    corruptExpected = true;
    for (const operation of ["create", "delete"] as const) {
      await rejects(engine.sdkMutation(operation, "Newbie", "/sdk/avdmanager", []), "LEASE_CORRUPT_RECORD");
      assert.equal(store.read().corrupt.length, 1);
    }
  });

  test("an SDK command for a name with no AVD refuses an orphan record and a running emulator of that name", async () => {
    host.addAvd("Gone");
    const lease = await acquire({ avd: "Gone" });
    await engine.release({ lease: lease.lease });
    host.avdList = [];
    // The idle orphan's emulator still runs.
    await rejects(engine.sdkMutation("delete", "Gone", "/sdk/avdmanager", []), "LEASE_RESERVED");
    assert.equal(record("Gone").kind, "idle");
    // With no record left, the running emulator still refuses the name.
    rmSync(join(root, "leases", "Gone.json"));
    await rejects(engine.sdkMutation("delete", "Gone", "/sdk/avdmanager", []), "EMULATOR_ALREADY_RUNNING");
  });

  test("a guarded create refuses a directory another AVD uses, and files its record under that directory", async () => {
    // Y's .ini points at X.avd (an alias layout); creating X would write Y's directory.
    host.addAvd("Y", { path: "/avds/X.avd" });
    await rejects(engine.sdkMutation("create", "X", "/sdk/avdmanager", ["create", "avd", "-n", "X"]), "INVALID_ARGUMENT");
    // A path argument would place the AVD where the package cannot check it.
    await rejects(engine.sdkMutation("create", "Z", "/sdk/avdmanager", ["create", "avd", "-n", "Z", "-p", "/avds/X.avd"]), "INVALID_ARGUMENT");
    host.sdkGroupSurvivors = 1;
    await rejects(engine.sdkMutation("create", "Fresh", "/sdk/avdmanager", ["create", "avd", "-n", "Fresh"]), "LEASE_NOT_GONE");
    assert.equal((record("Fresh") as { path: string }).path, "/avds/Fresh.avd");
  });

  for (const [layout, setUp] of [
    ["no AVD has the name", () => undefined],
    ["the AVD of that name lives elsewhere", () => { host.addAvd("X", { path: "/elsewhere/X.avd" }); }],
    ["the default directory is a link to the other AVD's", () => { host.avdList = []; host.addAvd("Y"); host.links.set("/avds/X.avd", "/avds/Y.avd"); }],
  ] as const) {
    test(`a guarded replace never writes a directory another AVD uses: ${layout}`, async () => {
      // `create --force --name X` deletes and recreates X.avd, whatever X.ini says.
      host.addAvd("Y", { path: "/avds/X.avd" });
      setUp();
      const lease = await acquire({ avd: "Y" });
      const error = await rejects(engine.sdkMutation("replace", "X", "/sdk/avdmanager", ["create", "avd", "--force", "-n", "X"]), "INVALID_ARGUMENT");
      assert.equal((error.details as { avd: string }).avd, "Y");
      assert.equal(host.lastSdkEnv, undefined, "avdmanager never ran");
      assert.equal(record("Y").id, lease.lease);
    });
  }

  test("create refuses an existing name whose default directory belongs to another AVD", async () => {
    host.addAvd("Y", { path: "/avds/X.avd" });
    host.addAvd("X", { path: "/elsewhere/X.avd" });
    await rejects(engine.sdkMutation("create", "X", "/sdk/avdmanager", ["create", "avd", "-n", "X"]), "ANDROID_AVD_ALREADY_EXISTS");
    assert.equal(host.lastSdkEnv, undefined);
  });

  test("a guarded replace refuses a path argument, and records the directory it will write", async () => {
    await rejects(engine.sdkMutation("replace", "Z", "/sdk/avdmanager", ["create", "avd", "--force", "-n", "Z", "--path", "/avds/Y.avd"]), "INVALID_ARGUMENT");
    host.sdkGroupSurvivors = 1;
    await rejects(engine.sdkMutation("replace", "Fresh", "/sdk/avdmanager", ["create", "avd", "--force", "-n", "Fresh"]), "LEASE_NOT_GONE");
    assert.equal((record("Fresh") as { path: string }).path, "/avds/Fresh.avd");
  });

  test("a guarded replace of an AVD in its own default directory still runs", async () => {
    host.addAvd("Pixel");
    await engine.sdkMutation("replace", "Pixel", "/sdk/avdmanager", ["create", "avd", "--force", "-n", "Pixel"]);
    assert.ok(host.lastSdkEnv);
    host.addAvd("Moved", { path: "/elsewhere/Moved.avd" });
    host.lastSdkEnv = undefined;
    await engine.sdkMutation("replace", "Moved", "/sdk/avdmanager", ["create", "avd", "--force", "-n", "Moved"]);
    assert.ok(host.lastSdkEnv);
  });

  /** Runs `change` just before the marker write of the next finalize. */
  const atMarkerWrite = (change: (emulator: FakeEmulator) => void) => {
    const shell = host.shell.bind(host);
    host.shell = async (serial, command) => {
      if (command.startsWith("echo ")) { host.shell = shell; change(host.emulator(serial)!); }
      return shell(serial, command);
    };
  };
  const idlePixel = async () => {
    host.addAvd("Pixel");
    await engine.release({ lease: (await acquire({ avd: "Pixel" })).lease });
  };

  test("a handoff that cannot write the marker leaves the emulator idle for the next caller", async () => {
    await idlePixel();
    const shell = host.shell.bind(host);
    host.shell = async (serial, command) => command.startsWith("echo ") ? { exitCode: 1, stdout: "", stderr: "" } : shell(serial, command);
    const failed = await rejects(acquire({ avd: "Pixel" }), "LEASE_HANDOFF_FAILED");
    assert.equal((failed.details as { avd: string }).avd, "Pixel", "names the AVD to avoid");
    assert.equal(record("Pixel").kind, "idle");
    host.shell = shell;
    assert.equal((await acquire({ avd: "Pixel" })).adopted, true);
  });

  test("a handoff whose emulator rebooted marks the lease failed and says why", async () => {
    await idlePixel();
    atMarkerWrite((emulator) => { emulator.bootId = host.newBootId(); });
    const error = await rejects(acquire({ avd: "Pixel" }), "LEASE_BOOT_UNCONFIRMED");
    const left = record("Pixel") as { id: string; kind: string; state: string };
    assert.deepEqual([left.kind, left.state, left.id], ["lease", "failed", (error.details as { lease: string }).lease]);
  });

  test("a new lease whose marker cannot be written is marked failed", async () => {
    host.addAvd("Pixel");
    const shell = host.shell.bind(host);
    host.shell = async (serial, command) => command.startsWith("echo ") ? { exitCode: 1, stdout: "", stderr: "" } : shell(serial, command);
    await rejects(acquire({ avd: "Pixel" }), "LEASE_MARKER_FAILED");
    assert.equal((record("Pixel") as { state: string }).state, "failed");
  });

  test("an SDK command whose helper gave no exit report keeps its record", async () => {
    host.addAvd("Pixel");
    host.sdkNoExitReport = true;
    await rejects(engine.sdkMutation("delete", "Pixel", "/sdk/avdmanager", ["delete", "avd", "-n", "Pixel"]), "LEASE_NOT_GONE");
    assert.equal(record("Pixel").kind, "sdk");
  });

  test("a guarded create compares its target directory without regard to case", async () => {
    engine = new LeaseEngine({ host, store, containment: new ContainmentAllowlist([]), avdHome: "/AVDS" });
    host.addAvd("Y", { path: "/avds/x.avd" });
    await rejects(engine.sdkMutation("create", "X", "/sdk/avdmanager", ["create", "avd", "-n", "X"]), "INVALID_ARGUMENT");
  });

  test("emulators and SDK commands are told the AVD home the engine resolved", async () => {
    host.addAvd("Pixel");
    await acquire({ avd: "Pixel" });
    assert.equal(host.lastLaunchEnv?.ANDROID_AVD_HOME, "/avds");
    host.addAvd("Tablet");
    await engine.sdkMutation("delete", "Tablet", "/sdk/avdmanager", ["delete", "avd", "-n", "Tablet"]);
    assert.equal(host.lastSdkEnv?.ANDROID_AVD_HOME, "/avds");
  });

  test("a corrupt record filed under an alias blocks serial pins and settings writes", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    host.runEmulator("Pixel", 5556);
    const target = await engine.pinTarget({ serial: "emulator-5556" });
    writeFileSync(join(root, "leases", "PixelAlias.json"), "{not json");
    corruptExpected = true;
    await rejects(engine.writeDeviceSetting(target, { namespace: "global", key: "k", value: "v" }), "LEASE_TARGET_CHANGED");
    await rejects(engine.pinTarget({ serial: "emulator-5556" }), "LEASE_TARGET_CHANGED");
  });

  test("a guarded start or storage edit of an AVD that does not exist is EMULATOR_NOT_FOUND", async () => {
    await rejects(engine.startOrdinary({ name: "Missing" }), "EMULATOR_NOT_FOUND");
    await rejects(engine.storageEdit("Missing", async () => undefined), "EMULATOR_NOT_FOUND");
  });

  test("an emulator started under a differently cased name is that AVD running", async () => {
    host.addAvd("Pixel_9");
    host.runEmulator("pixel_9", 5556);
    await rejects(engine.storageEdit("Pixel_9", async () => undefined), "EMULATOR_ALREADY_RUNNING");
    await rejects(engine.sdkMutation("delete", "Pixel_9", "/sdk/avdmanager", []), "EMULATOR_ALREADY_RUNNING");
    const stopped = await engine.stopOrdinary({ serial: "emulator-5556" });
    assert.equal(stopped.stopped, true);
  });

  test("a record filed under a differently cased name is never overwritten", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const original = readFileSync(join(root, "leases", "Pixel.json"), "utf8");
    // Pixel's emulator stops and the AVD is deleted; a new AVD differs only in case.
    host.stopEmulator(host.emulator(lease.serial)!);
    host.avdList = [];
    host.addAvd("pixel");
    await rejects(acquire({ avd: "pixel" }), "LEASE_HELD");
    assert.equal(readFileSync(join(root, "leases", "Pixel.json"), "utf8"), original);
    assert.deepEqual(readdirSync(join(root, "leases")).filter((f) => f.endsWith(".json")), ["Pixel.json"]);
  });

  test("a handle pin refuses a corrupt record under an alias", async () => {
    host.addAvd("Pixel");
    host.addAvd("PixelAlias", { path: "/avds/Pixel.avd" });
    const started = await engine.startOrdinary({ name: "Pixel" });
    writeFileSync(join(root, "leases", "PixelAlias.json"), "{not json");
    corruptExpected = true;
    await rejects(engine.pinTarget({ handle: started.handle! }), "LEASE_TARGET_CHANGED");
  });

  test("a guarded stop over an idle record filed in another case writes the same file", async () => {
    host.addAvd("Pixel_9");
    host.runEmulator("pixel_9", 5556);
    const lease = await acquire({ avd: "Pixel_9", takeRunning: true });
    await engine.release({ lease: lease.lease });
    const stopped = await engine.stopOrdinary({ serial: "emulator-5556" });
    assert.equal(stopped.stopped, true);
    assert.deepEqual(readdirSync(join(root, "leases")).filter((f) => f.endsWith(".json")), []);
  });

  test("reclaiming an expired record filed in another case replaces it in place", async () => {
    host.addAvd("Pixel");
    const old = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    host.stopEmulator(host.emulator(old.serial)!);
    host.avdList = [];
    host.addAvd("pixel");
    host.advance(61_000);
    const lease = await acquire({ avd: "pixel", reclaim: true });
    assert.equal(lease.avd, "pixel");
    assert.deepEqual(readdirSync(join(root, "leases")).filter((f) => f.endsWith(".json")), ["Pixel.json"]);
    assert.equal(store.read().records[0].record.id, lease.lease);
  });
});

describe("spec audit", () => {
  /** Runs `other` once, just before the `nth` lock section taken from now on. */
  const beforeSection = (nth: number, other: () => Promise<unknown>) => {
    let count = 0;
    host.beforeLock = async () => {
      if (++count !== nth) return;
      host.beforeLock = null;
      await other();
    };
  };

  test("two starts of one lease boot it once and never stop it", async () => {
    host.addAvd("Pixel");
    const { lease, serial } = await acquire({ avd: "Pixel" });
    host.stopEmulator(host.emulator(serial)!);
    let other: unknown;
    beforeSection(2, async () => { other = await engine.startOrdinary({ name: "Pixel", lease }).catch((error) => error); });
    const started = await engine.startOrdinary({ name: "Pixel", lease });
    assert.equal(started.started, true);
    // The other start found it booting: it changed nothing.
    assert.equal((other as { code: string }).code, "LEASE_NOT_READY");
    assert.deepEqual([host.kills, host.launches.length, record("Pixel").state], [[], 2, "ready"]);
    assert.equal((await engine.check({ lease })).serial, started.serial);
  });

  test("stop --serial --lease never stops another serial", async () => {
    host.addAvd("Pixel");
    const { lease } = await acquire({ avd: "Pixel" });
    // The lease moves to another port if anything runs between the serial check and the stop.
    beforeSection(2, async () => {
      host.stopEmulator(host.emulator("emulator-5554")!);
      host.boundPorts.add(5555);
      await engine.restart({ lease });
    });
    assert.deepEqual(await engine.stopOrdinary({ serial: "emulator-5554", lease }), { avdName: "Pixel", serial: "emulator-5554", stopped: true });
    assert.deepEqual(host.kills, ["emulator-5554"]);
  });

  test("start --lease leaves a stopping lease whose emulator still runs alone", async () => {
    host.addAvd("Pixel");
    const { lease, serial } = await acquire({ avd: "Pixel" });
    host.emulator(serial)!.survivesKill = true;
    await rejects(engine.release({ lease, stop: true }), "LEASE_NOT_GONE");
    host.kills = [];
    await rejects(engine.startOrdinary({ name: "Pixel", lease }), "LEASE_NOT_READY");
    assert.deepEqual([host.kills, record("Pixel").state], [[], "stopping"]);
  });

  test("an ordinary start whose guest stays offline is registered, not killed", async () => {
    host.addAvd("Pixel");
    host.at(1, () => { host.emulator("emulator-5554")!.offline = true; });
    // It never finishes booting, but it registered: it is left running, with no record.
    await rejects(engine.startOrdinary({ name: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.deepEqual([host.emulators.length, host.kills, records()], [1, [], []]);
  });

  /** A failed lease whose launch is alive, never registered, and whose AVD is gone. */
  const failedOrphan = async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: null, bootAfterMs: null };
    await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 10 }), "EMULATOR_BOOT_TIMEOUT");
    host.avdList = [];
  };

  test("recover leaves an orphan it cannot classify unchanged, reports it, and a retry clears it", async () => {
    await failedOrphan();
    const before = record("Pixel");
    host.procinfoFails = true;
    const error = await rejects(engine.recover({ avd: "Pixel" }), "ADB_QUERY_FAILED") as any;
    assert.deepEqual(error.details.records.map((r: any) => [r.action, r.code]), [["kept", "ADB_QUERY_FAILED"]]);
    assert.deepEqual([record("Pixel"), host.signals], [before, []]);
    host.procinfoFails = false;
    assert.equal((await engine.recover({ avd: "Pixel" })).records[0].action, "stopped");
    assert.equal(records().length, 0);
  });

  for (const orphan of [false, true]) {
    test(`recover reports an SDK record whose writer cannot be inspected (${orphan ? "orphan" : "AVD"})`, async () => {
      host.addAvd("Pixel");
      host.sdkGroupSurvivors = 1;
      await rejects(engine.sdkMutation("replace", "Pixel", "/sdk/avdmanager", []), "LEASE_NOT_GONE");
      const before = record("Pixel");
      if (orphan) host.avdList = [];
      host.procinfoFails = true;
      const error = await rejects(engine.recover({ avd: "Pixel" }), "ADB_QUERY_FAILED") as any;
      assert.deepEqual(error.details.records.map((r: any) => [r.kind, r.action, r.code]), [["sdk", "kept", "ADB_QUERY_FAILED"]]);
      assert.deepEqual(record("Pixel"), before);
    });
  }

  test("recover's conflict lists corrupt files too", async () => {
    corruptExpected = true;
    host.addAvd("Pixel");
    host.addAvd("Alias", { path: "/avds/Pixel.avd" });
    await acquire({ avd: "Pixel" });
    writeFileSync(join(root, "leases", "Alias.json"), "{");
    const error = await rejects(engine.recover({ avd: "Pixel" }), "LEASE_CONFLICTING_RECORDS") as any;
    assert.deepEqual(error.details.files.sort(), ["Alias", "Pixel"].map((n) => join(root, "leases", `${n}.json`)));
  });

  test("a reservation left by a start that died does not block pins", async () => {
    host.addAvd("Pixel");
    // The starter dies during its registration wait.
    beforeSection(2, async () => { throw new Error("starter died"); });
    const sleep = host.sleep.bind(host);
    host.sleep = async (ms) => { await sleep(ms); if (host.emulator("emulator-5554")?.listed) throw new Error("starter died"); };
    await assert.rejects(engine.startOrdinary({ name: "Pixel" }), /starter died/);
    host.beforeLock = null;
    host.sleep = sleep;
    assert.equal(record("Pixel").kind, "ordinary");
    const target = await engine.pinTarget({ serial: "emulator-5554" });
    assert.equal(target.avd, "Pixel");
    assert.equal(records().length, 0);
  });

  test("a leased settings write makes the checks lease check makes", async () => {
    corruptExpected = true;
    host.addAvd("Pixel");
    host.addAvd("Alias", { path: "/avds/Pixel.avd" });
    const { lease, serial } = await acquire({ avd: "Pixel" });
    const target = await engine.pinTarget({ lease });
    const write = () => engine.writeDeviceSetting(target, { namespace: "global", key: "k", value: "1" });
    host.endpoint = { key: "tcp:127.0.0.1:5039", port: 5039 };
    await rejects(write(), "LEASE_ENDPOINT_MISMATCH");
    host.endpoint = { key: "tcp:127.0.0.1:5037", port: 5037 };
    writeFileSync(join(root, "leases", "Alias.json"), "{");
    await rejects(write(), "LEASE_CONFLICTING_RECORDS");
    assert.deepEqual(host.emulator(serial)!.settings, {});
    rmSync(join(root, "leases", "Alias.json"));
    await write();
    assert.deepEqual(host.emulator(serial)!.settings, { "global/k": "1" });
  });

  test("a marker write that times out is a failed marker write", async () => {
    host.addAvd("Pixel");
    host.markerWriteHangs = true;
    await rejects(acquire({ avd: "Pixel" }), "LEASE_MARKER_FAILED");
    assert.equal(record("Pixel").state, "failed");
  });

  test("an lsof failure over a booting launch cannot tell, and changes nothing", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { bootAfterMs: null };
    // While the first boot wait is under way and before anything recorded the registration.
    // The wait swallows errors, so what happened there is asserted afterwards.
    let seen: unknown;
    beforeSection(3, async () => {
      host.advance(3_000);
      const before = record("Pixel");
      host.lsofFails = true;
      const code = (error: { code: string }) => error.code;
      const codes = [await engine.release({ lease: before.id }).catch(code), await engine.restart({ lease: before.id }).catch(code)];
      seen = { codes, unchanged: JSON.stringify(record("Pixel")) === JSON.stringify(before), registered: (before.launch as { registered: boolean }).registered };
      host.lsofFails = false;
    });
    await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.deepEqual(seen, { codes: ["ADB_QUERY_FAILED", "ADB_QUERY_FAILED"], unchanged: true, registered: false });
  });

  test("status fails when it cannot tell whether an idle emulator is still the same one", async () => {
    host.addAvd("Pixel");
    const { lease } = await acquire({ avd: "Pixel" });
    await engine.release({ lease });
    host.lsofFails = true;
    await rejects(engine.status(), "ADB_QUERY_FAILED");
    host.lsofFails = false;
    assert.equal((await engine.status()).avds[0].state, "idle");
  });

  test("an unreadable host boot is an ADB query failure and leaves no record", async () => {
    host.addAvd("Pixel");
    host.hostBootFails = true;
    await rejects(acquire({ avd: "Pixel" }), "ADB_QUERY_FAILED");
    await rejects(engine.startOrdinary({ name: "Pixel" }), "ADB_QUERY_FAILED");
    await rejects(engine.sdkMutation("replace", "Pixel", "/sdk/avdmanager", []), "ADB_QUERY_FAILED");
    assert.deepEqual([records(), host.launches], [[], []]);
  });

  test("a handed-off lease survives ADB losing sight of its emulator", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    await engine.release({ lease: first.lease });
    const { lease, serial } = await acquire({ avd: "Pixel", ttlSeconds: 60 });
    const before = record("Pixel") as Record<string, any>;
    assert.equal(before.launch, null);
    // The ADB server restarts: the emulator runs on, but is not listed for a moment.
    host.emulator(serial)!.listed = false;
    await rejects(engine.release({ lease, stop: true }), "ADB_QUERY_FAILED");
    await rejects(engine.release({ lease }), "ADB_QUERY_FAILED");
    await rejects(engine.restart({ lease }), "ADB_QUERY_FAILED");
    await host.sleep(120_000);
    await rejects(engine.recover({ avd: "Pixel" }), "ADB_QUERY_FAILED");
    assert.deepEqual([record("Pixel"), host.kills], [before, []]);
    host.emulator(serial)!.listed = true;
    assert.equal((await engine.release({ lease, stop: true })).stopped, true);
    assert.deepEqual(host.kills, [serial]);
  });

  test("a program that is not an emulator blocks nothing but its own serial", async () => {
    host.addAvd("Pixel");
    host.simulators.push({ serial: "emulator-5554", process: host.spawnProcess("/opt/droidsim/apksim run", "/opt/droidsim/apksim") });
    const { lease, serial } = await acquire({ avd: "Pixel" });
    assert.equal(serial, "emulator-5556"); // its port stays taken
    await engine.check({ lease });
    assert.deepEqual((await engine.status()).avds.map((a) => [a.name, a.state]), [["Pixel", "leased"]]);
    await rejects(engine.stopOrdinary({ serial: "emulator-5554" }), "EMULATOR_UNKNOWN_AVD");
    await rejects(engine.pinTarget({ serial: "emulator-5554" }), "EMULATOR_UNKNOWN_AVD");
    assert.deepEqual(host.kills, []);
    // Which program serves it must be known: otherwise it could be a hung emulator.
    host.lsofFails = true;
    await rejects(engine.release({ lease }), "ADB_QUERY_FAILED");
  });

  test("a hung emulator whose console is dead is never taken for another program", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    const emulator = host.runEmulator("Other", 5554);
    emulator.consoleDead = true;
    await rejects(acquire({ avd: "Pixel" }), "ADB_QUERY_FAILED");
    emulator.process.args = "/sdk/emulator/qemu/darwin-aarch64/qemu-system-aarch64"; // names no AVD
    await rejects(acquire({ avd: "Pixel" }), "ADB_QUERY_FAILED");
    host.processes = []; // its process is gone from ps: nothing says what it was
    await rejects(acquire({ avd: "Pixel" }), "ADB_QUERY_FAILED");
  });
});

describe("phase 3: what a refusal tells the caller", () => {
  test("following the hints clears the caller's own hung emulator", async () => {
    host.addAvd("Pixel");
    const { lease, serial } = await acquire({ avd: "Pixel" });
    host.emulator(serial)!.survivesKill = true;
    const hint = (error: Record<string, unknown>) => errorHint(error as { code: string })!;
    // Twice, as the hint says; then recover, which waits for the stop to be five minutes old.
    for (let i = 0; i < 2; i++) assert.match(hint(await rejects(engine.release({ lease, stop: true }), "LEASE_NOT_GONE")), /release --lease .* --stop.* five minutes.*lease recover --avd Pixel/s);
    const early = hint(await rejects(engine.recover({ avd: "Pixel" }), "LEASE_HELD"));
    assert.match(early, /five minutes/);
    assert.doesNotMatch(early, /live lease/);
    host.advance(5 * 60_000);
    assert.equal((await engine.recover({ avd: "Pixel" })).recovered, true);
    assert.deepEqual(records(), []);
  });

  test("taking over a dead holder's running emulator needs both flags, and the hint gives both", async () => {
    host.addAvd("Pixel");
    await acquire({ avd: "Pixel" });
    host.advance(2 * 3600_000);
    const stale = await rejects(acquire({ avd: "Pixel" }), "LEASE_HELD");
    assert.match(errorHint(stale as { code: string })!, /lease acquire --avd Pixel --reclaim/);
    const running = await rejects(acquire({ avd: "Pixel", reclaim: true }), "LEASE_RUNNING_UNLEASED");
    assert.match(errorHint(running as { code: string })!, /lease acquire --avd Pixel --reclaim --take-running/);
    assert.equal((await acquire({ avd: "Pixel", reclaim: true, takeRunning: true })).adopted, true);
  });

  test("a lease whose guest hangs can be ended by following the hint", async () => {
    for (const call of [(lease: string) => engine.release({ lease }), (lease: string) => engine.startOrdinary({ name: "Pixel", lease })]) {
      host.addAvd("Pixel");
      host.runEmulator("Pixel", 5556);
      const { lease, serial } = await acquire({ avd: "Pixel", takeRunning: true });
      hangGuest(serial, "guest");
      const error = await rejects(call(lease), "LEASE_BOOT_UNCONFIRMED");
      assert.equal((error.details as { lease: string }).lease, lease);
      assert.ok(errorHint(error as { code: string })!.includes(`lease release --lease ${lease} --stop`));
      assert.equal((await engine.release({ lease, stop: true })).stopped, true);
      host.emulators = []; host.processes = []; host.avdList = [];
    }
  });

  test("an ordinary start whose guest stays offline is stopped by following the hint", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5556);
    hangGuest("emulator-5556", "offline");
    const error = await rejects(engine.startOrdinary({ name: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    const hint = errorHint(error as { code: string })!;
    // `status` lists only emulators that answer, so it cannot show that this one is gone.
    assert.doesNotMatch(hint, /emulator status|is gone/);
    assert.match(hint, /if you started it, run `[^`]*stop --serial emulator-5556`/);
    await engine.stopOrdinary({ serial: "emulator-5556" });
    assert.equal(host.emulator("emulator-5556"), undefined);
    assert.equal((await engine.startOrdinary({ name: "Pixel" })).started, true);
  });

  test("a holder whose emulator rebooted gets the same emulator back by following the hint", async () => {
    host.addAvd("Pixel");
    const first = await acquire({ avd: "Pixel" });
    host.emulator(first.serial)!.bootId = host.newBootId();
    const hint = errorHint(await rejects(engine.check({ lease: first.lease }), "LEASE_REBOOTED") as { code: string })!;
    assert.match(hint, new RegExp(`lease release --lease ${first.lease}\`.*lease acquire --avd Pixel --take-running --purpose P`, "s"));
    await engine.release({ lease: first.lease });
    const again = await acquire({ avd: "Pixel", takeRunning: true });
    assert.deepEqual([again.adopted, again.serial, host.kills], [true, first.serial, []]);
  });

  for (const adopted of [false, true]) {
    test(`check of ${adopted ? "an adopted" : "a launched"} emulator that ADB does not list right now cannot tell, and the lease stands`, async () => {
      host.addAvd("Pixel");
      if (adopted) host.runEmulator("Pixel", 5556);
      const { lease, serial } = await acquire({ avd: "Pixel", takeRunning: adopted });
      host.emulator(serial)!.listed = false;
      const before = records();
      const error = await rejects(engine.check({ lease }), "ADB_QUERY_FAILED");
      assert.equal((error.details as { lease: string }).lease, lease);
      assert.doesNotMatch(errorHint(error as { code: string })!, /release|acquire/);
      assert.deepEqual(records(), before);
      host.emulator(serial)!.listed = true;
      await engine.check({ lease });
    });
  }

  test("recover on another holder's live lease is told to leave it", async () => {
    host.addAvd("Pixel");
    await acquire({ avd: "Pixel" });
    assert.match(errorHint(await rejects(engine.recover({ avd: "Pixel" }), "LEASE_HELD") as { code: string })!, /live lease/);
  });

  test("every refusal over a lease names its holder and never the ID as the caller's", async () => {
    host.addAvd("Pixel");
    const { lease, serial } = await acquire({ avd: "Pixel" });
    const refused: Array<() => Promise<unknown>> = [
      () => acquire({ avd: "Pixel" }), () => engine.startOrdinary({ name: "Pixel" }), () => engine.stopOrdinary({ serial }),
      () => engine.storageEdit("Pixel", async () => {}), () => engine.checkSdkMutation("delete", "Pixel", ["delete"]),
    ];
    for (const call of refused) heldBy(await rejects(call(), "LEASE_HELD"), lease);
    host.advance(2 * 3600_000);
    heldBy(await rejects(acquire({ avd: "Pixel" }), "LEASE_HELD"), lease, "expired");
    host.avdList = [];
    heldBy(await rejects(engine.checkSdkMutation("delete", "Pixel", ["delete"]), "LEASE_HELD"), lease, "expired");
  });

  test("a restart that times out says the lease was kept and where the log is", async () => {
    host.addAvd("Pixel");
    const { lease } = await acquire({ avd: "Pixel" });
    host.nextLaunch = { bootAfterMs: null };
    const error = await rejects(engine.restart({ lease, bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    const details = error.details as Record<string, unknown>;
    assert.deepEqual([details.lease, details.leaseKept, details.log], [lease, true, (record("Pixel").launch as { log: string }).log]);
  });
});

describe("phase 3: authority checks stay with their action", () => {
  test("stop --lease with another serial refuses inside the release and keeps the lease", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    await rejects(engine.stopOrdinary({ lease: lease.lease, serial: "emulator-5598" }), "LEASE_WRONG_DEVICE");
    assert.equal(record("Pixel").state, "ready");
    assert.equal(host.kills.length, 0);
  });

  test("start --lease restarts a stopped leased AVD headless, as lease restart does", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    host.emulators = [];
    host.processes = host.processes.filter((p) => !p.args.includes("Pixel"));
    const started = await engine.startOrdinary({ name: "Pixel", lease: lease.lease });
    assert.equal(started.started, true);
    assert.ok(host.launches.at(-1)!.request.args.includes("-no-window"));
  });

  test("start --lease of another AVD refuses without touching the lease's emulator", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    const lease = await acquire({ avd: "Pixel" });
    await rejects(engine.startOrdinary({ name: "Other", lease: lease.lease }), "LEASE_WRONG_DEVICE");
    assert.equal(host.launches.length, 1);
    assert.equal(host.kills.length, 0);
  });

  test("a lease target is refused once the lease restarted onto a new boot", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const target = await engine.pinTarget({ lease: lease.lease });
    await engine.restart({ lease: lease.lease });
    await rejects(engine.writeDeviceSetting(target, { namespace: "global", key: "k", value: "v" }), "LEASE_TARGET_CHANGED");
  });

  test("a settings write checks the namespace at run time", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    const target = await engine.pinTarget({ lease: lease.lease });
    await rejects(engine.writeDeviceSetting(target, { namespace: "bogus; reboot" as "global", key: "k", value: "v" }), "INVALID_ARGUMENT");
  });
});

describe("phase 3: guarded ordinary start", () => {
  test("refuses an option off the allowlist before anything, even when the AVD already runs", async () => {
    host.addAvd("Pixel");
    host.runEmulator("Pixel", 5556);
    await rejects(engine.startOrdinary({ name: "Pixel", options: ["-port", "5560"] }), "LEASE_OPTION_REFUSED");
    await rejects(engine.startOrdinary({ name: "Pixel", mode: "warm" as "cold" }), "INVALID_ARGUMENT");
  });

  test("waits for the boot to complete before reporting booted", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { bootAfterMs: 60_000 };
    const before = host.now();
    const started = await engine.startOrdinary({ name: "Pixel" });
    assert.deepEqual([started.booted, started.started], [true, true]);
    assert.ok(host.now() - before >= 60_000);
    assert.equal(host.emulator(started.serial)!.booted, true);
  });

  test("a registered start that never finishes booting is EMULATOR_BOOT_TIMEOUT", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { bootAfterMs: null };
    await rejects(engine.startOrdinary({ name: "Pixel", bootTimeoutSeconds: 60 }), "EMULATOR_BOOT_TIMEOUT");
  });

  test("an already running AVD is reported booted only once it has booted", async () => {
    host.addAvd("Pixel");
    const emulator = host.runEmulator("Pixel", 5556, { booted: false });
    host.at(30_000, () => { emulator.booted = true; });
    const started = await engine.startOrdinary({ name: "Pixel" });
    assert.deepEqual([started.serial, started.booted, started.started], ["emulator-5556", true, false]);
  });

  /** Runs `takeover` the first time a boot wait sleeps, when no lock is held. */
  const duringWait = (takeover: () => Promise<void> | void) => {
    const sleep = host.sleep.bind(host);
    host.sleep = async (ms) => {
      host.sleep = sleep;
      await takeover();
      await sleep(ms);
    };
  };

  test("a start waiting on a running AVD never returns the emulator another caller leased on its serial", async () => {
    host.addAvd("Pixel");
    const emulator = host.runEmulator("Pixel", 5554, { booted: false });
    let leased: string | undefined;
    duringWait(async () => {
      host.stopEmulator(emulator);
      leased = (await acquire({ avd: "Pixel" })).serial;
    });
    await rejects(engine.startOrdinary({ name: "Pixel" }), "LEASE_HELD");
    assert.equal(leased, "emulator-5554");
  });

  test("a start waiting on a running AVD fails when another emulator process replaced it", async () => {
    host.addAvd("Pixel");
    const emulator = host.runEmulator("Pixel", 5554, { booted: false });
    duringWait(() => {
      host.stopEmulator(emulator);
      host.runEmulator("Pixel", 5554);
    });
    await rejects(engine.startOrdinary({ name: "Pixel" }), "EMULATOR_START_FAILED");
  });

  /** Both ways a start waits for boot: its own launch, or an emulator already running. */
  for (const launched of [true, false]) {
    const kind = launched ? "launched" : "already running";
    const prepare = () => {
      host.addAvd("Pixel");
      if (launched) host.nextLaunch = { bootAfterMs: 60_000 };
      else {
        const emulator = host.runEmulator("Pixel", 5554, { booted: false });
        host.at(60_000, () => { emulator.booted = true; });
      }
    };
    /** Runs `action` once, unlocked, when the emulator is registered and no record is left. */
    const onceRegistered = (action: () => Promise<unknown>) => {
      const sleep = host.sleep.bind(host);
      host.sleep = async (ms) => {
        if (host.emulator("emulator-5554") && !readdirSync(join(root, "leases")).some((file) => file.endsWith(".json"))) {
          host.sleep = sleep;
          await action();
        }
        await sleep(ms);
      };
    };

    test(`a start waiting for its ${kind} emulator refuses when another caller leases that same emulator`, async () => {
      prepare();
      let lease: string | undefined;
      onceRegistered(async () => { lease = (await acquire({ avd: "Pixel", takeRunning: true })).lease; });
      const error = await rejects(engine.startOrdinary({ name: "Pixel" }), "LEASE_HELD");
      heldBy(error, lease);
      assert.equal(record("Pixel").id, lease, "the lease is untouched");
    });

    test(`a start returns its ${kind} emulator and drops the idle record a finished lease left`, async () => {
      prepare();
      let released = false;
      onceRegistered(async () => {
        const { lease } = await acquire({ avd: "Pixel", takeRunning: true });
        await engine.release({ lease });
        released = true;
      });
      assert.equal((await engine.startOrdinary({ name: "Pixel" })).serial, "emulator-5554");
      assert.ok(released);
      assert.deepEqual(readdirSync(join(root, "leases")).filter((file) => file.endsWith(".json")), []);
      await rejects(acquire({ avd: "Pixel" }), "LEASE_RUNNING_UNLEASED");
    });

    test(`a start that lost its ${kind} emulator leaves the replacement's idle record alone`, async () => {
      prepare();
      onceRegistered(async () => {
        host.stopEmulator(host.emulator("emulator-5554")!);
        await engine.release({ lease: (await acquire({ avd: "Pixel" })).lease });
      });
      await rejects(engine.startOrdinary({ name: "Pixel" }), "EMULATOR_START_FAILED");
      assert.equal(record("Pixel").kind, "idle");
      assert.equal((await acquire({ avd: "Pixel" })).adopted, true);
    });

    test(`a start refuses its ${kind} emulator when a stop of it is unfinished`, async () => {
      prepare();
      onceRegistered(async () => {
        host.emulator("emulator-5554")!.survivesKill = true;
        await rejects(engine.stopOrdinary({ serial: "emulator-5554" }), "LEASE_NOT_GONE");
      });
      await rejects(engine.startOrdinary({ name: "Pixel" }), "LEASE_RESERVED");
      assert.equal((record("Pixel") as { state: string }).state, "stopping");
    });
  }
});

describe("phase 3: SDK mutations", () => {
  const avdmanager = "/sdk/avdmanager";
  const createArgs = (name: string) => ["create", "avd", "--name", name, "--package", "img", "--device", "pixel"];

  test("a replace of a name that is not an AVD gets create's directory checks", async () => {
    host.addAvd("Pixel");
    const lease = await acquire({ avd: "Pixel" });
    void lease;
    // A record already claims /avds/Fresh.avd (filed under another name).
    const claim = { ...record("Pixel"), avd: "Elsewhere", id: "0123abcd", path: "/avds/Fresh.avd" };
    writeFileSync(join(root, "leases", "Elsewhere.json"), JSON.stringify(claim));
    await rejects(engine.sdkMutation("replace", "Fresh", avdmanager, ["create", "avd", "--force", "--name", "Fresh"]), "LEASE_RESERVED");
    assert.deepEqual(host.sdkCommands, []);
  });

  test("create configures the new AVD in the same section", async () => {
    host.sdkEffect = (_program, args) => { if (args[0] === "create") host.addAvd("Fresh"); };
    const seen: string[] = [];
    await engine.sdkMutation("create", "Fresh", avdmanager, createArgs("Fresh"), { configure: async (path) => { seen.push(path); } });
    assert.deepEqual(seen, ["/avds/Fresh.avd"]);
    assert.equal(records().length, 0);
  });

  test("a failed configure after a fresh create deletes the new AVD under the lock and keeps the cause", async () => {
    host.sdkEffect = (_program, args) => {
      if (args[0] === "create") host.addAvd("Fresh");
      if (args[0] === "delete") host.avdList = host.avdList.filter((a) => a.name !== "Fresh");
    };
    const error = await rejects(engine.sdkMutation("create", "Fresh", avdmanager, createArgs("Fresh"), {
      configure: async () => { throw { code: "ANDROID_AVD_CREATE_FAILED", message: "config.ini is not writable" }; },
      rollbackArgs: ["delete", "avd", "--name", "Fresh"],
    }), "ANDROID_AVD_CREATE_FAILED");
    assert.equal(error.message, "config.ini is not writable");
    assert.deepEqual((error.details as { cleanup: unknown }).cleanup, { attempted: true, succeeded: true, recover: false });
    assert.deepEqual(host.sdkCommands.map((args) => args[0]), ["create", "delete"]);
    assert.equal(records().length, 0);
  });

  test("a create whose writer is not confirmed gone fails and configures nothing on top of it", async () => {
    host.sdkEffect = (_program, args) => { if (args[0] === "create") host.addAvd("Fresh"); };
    host.sdkGroupSurvivors = 1;
    let configured = false;
    await rejects(engine.sdkMutation("create", "Fresh", avdmanager, createArgs("Fresh"), { configure: async () => { configured = true; }, rollbackArgs: ["delete", "avd", "--name", "Fresh"] }), "LEASE_NOT_GONE");
    assert.equal(configured, false);
    assert.deepEqual(host.sdkCommands.map((args) => args[0]), ["create"]);
    assert.equal(record("Fresh").kind, "sdk");
  });

  test("a create whose files are inconsistent fails and keeps the record for recover", async () => {
    engine = new LeaseEngine({ host, store, containment: new ContainmentAllowlist([]), avdHome: "/avds", sdkFilesConsistent: async () => false });
    host.sdkEffect = (_program, args) => { if (args[0] === "create") host.addAvd("Fresh"); };
    await rejects(engine.sdkMutation("create", "Fresh", avdmanager, createArgs("Fresh"), { configure: async () => undefined }), "LEASE_NOT_GONE");
    assert.equal(record("Fresh").kind, "sdk");
  });

  test("a failed configure of a replaced AVD does not delete it", async () => {
    host.addAvd("Pixel");
    await rejects(engine.sdkMutation("replace", "Pixel", avdmanager, ["create", "avd", "--force", "--name", "Pixel"], {
      configure: async () => { throw { code: "ANDROID_AVD_CREATE_FAILED", message: "nope" }; },
      rollbackArgs: ["delete", "avd", "--name", "Pixel"],
    }), "ANDROID_AVD_CREATE_FAILED");
    assert.deepEqual(host.sdkCommands.map((args) => args[0]), ["create"]);
  });
});

describe("which process is the launch's own emulator", () => {
  const NAMED = "/tweaks/launches/1a2b/sdk/emulator/qemu/darwin-aarch64/Pixel";

  test("a launcher that replaces itself with a program elsewhere registers, leased and unleased", async () => {
    host.addAvd("Pixel");
    host.addAvd("Other");
    host.nextLaunch = { execInPlace: NAMED };
    const lease = await acquire({ avd: "Pixel", window: true });
    assert.equal(record("Pixel").state, "ready");
    await engine.release({ lease: lease.lease, stop: true });
    host.nextLaunch = { execInPlace: NAMED };
    const started = await engine.startOrdinary({ name: "Other" });
    assert.equal(started.started, true);
    await engine.pinTarget({ handle: started.handle! });
  });

  test("a program elsewhere in the group that the launcher did not become is not ours", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { bootAfterMs: null };
    host.at(1_000, () => { host.emulator("emulator-5554")!.process.path = NAMED; });
    await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.deepEqual([record("Pixel").state, host.kills], ["failed", []]);
  });

  test("a stranger that reuses the launch's PID and group is not ours", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: null, bootAfterMs: null };
    host.at(1_000, () => {
      const launcher = host.processes.find((p) => p.pid === host.launches[0].pid)!;
      const emulator = host.emulator("emulator-5554")!;
      // Same AVD, serial, group and QEMU, but the group's leader started later.
      launcher.startSec += 1;
      emulator.listed = true;
      emulator.booted = true;
    });
    const error = await rejects(acquire({ avd: "Pixel", bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.equal((error.details as Record<string, unknown>).recover, true);
    assert.deepEqual([record("Pixel").state, host.kills, host.signals], ["failed", [], []]);
  });

  test("an unleased start's handle ends with its process group", async () => {
    host.addAvd("Pixel");
    const { handle } = await engine.startOrdinary({ name: "Pixel" });
    host.processes.find((p) => p.pid === handle!.launch.pid)!.startSec += 1;
    await rejects(engine.pinTarget({ handle: handle! }), "LEASE_TARGET_CHANGED");
  });

  test("the launch's PID with another start time is not the launcher", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { execInPlace: NAMED, registerAfterMs: 3_000 };
    host.at(1_000, () => { host.emulator("emulator-5554")!.process.startUsec += 1; });
    await rejects(acquire({ avd: "Pixel", window: true, bootTimeoutSeconds: 30 }), "EMULATOR_BOOT_TIMEOUT");
    assert.deepEqual(host.kills, []);
  });
});

describe("an emulator that exits during its boot", () => {
  const contained = () => {
    engine = new LeaseEngine({ host, store, containment: { covers: async () => true } as unknown as ContainmentAllowlist, avdHome: "/avds" });
  };
  const details = (error: Record<string, unknown>) => error.details as Record<string, unknown>;
  /** Runs the operation and returns its failure with the simulated seconds it took. */
  const failure = async (operation: () => Promise<unknown>, code = "EMULATOR_START_FAILED") => {
    const start = host.now();
    const error = await rejects(operation(), code);
    return { error, details: details(error), seconds: (host.now() - start) / 1000 };
  };

  test("a lease fails promptly, names the log and keeps its record until recover", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
    const { details: got, seconds } = await failure(() => acquire({ avd: "Pixel" }));
    assert.ok(seconds <= 15, `took ${seconds} s`);
    assert.deepEqual(got, { lease: record("Pixel").id, avd: "Pixel", leaseKept: true, log: got.log, exited: true, recover: true });
    assert.match(got.log as string, /Pixel/);
    assert.deepEqual([record("Pixel").state, host.kills, host.signals], ["failed", [], []]);
    // The hint's own steps work.
    assert.match(errorHint({ code: "EMULATOR_START_FAILED", details: got })!, /details\.log.*lease recover --avd Pixel/);
    assert.equal((await engine.recover({ avd: "Pixel" })).recovered, true);
    assert.deepEqual(host.signals, []);
    assert.equal((await acquire({ avd: "Pixel" })).avd, "Pixel");
  });

  test("a launch known to stay in its group frees the AVD and its port", async () => {
    contained();
    host.addAvd("Pixel");
    host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
    const { details: got } = await failure(() => acquire({ avd: "Pixel", port: 5554 }));
    assert.deepEqual([got.leaseKept, got.exited, got.recover], [false, true, undefined]);
    assert.deepEqual(records(), []);
    assert.equal((await acquire({ avd: "Pixel", port: 5554 })).serial, "emulator-5554");
  });

  test("an unleased start reports the exit, before and after it registers", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
    const before = await failure(() => engine.startOrdinary({ name: "Pixel" }));
    assert.ok(before.seconds <= 15, `took ${before.seconds} s`);
    assert.deepEqual(before.details, { avd: "Pixel", log: before.details.log, exited: true, recover: true });
    assert.equal(record("Pixel").state, "failed");
    await engine.recover({ avd: "Pixel" });
    host.nextLaunch = { registerAfterMs: 1_000, bootAfterMs: null, exitAfterMs: 20_000 };
    const after = await failure(() => engine.startOrdinary({ name: "Pixel" }));
    assert.ok(after.seconds <= 32, `took ${after.seconds} s`);
    assert.deepEqual(after.details, { avd: "Pixel", log: after.details.log, exited: true });
    assert.match(after.details.log as string, /Pixel/);
    assert.deepEqual(records(), []);
  });

  test("a registered lease that exits is removed when new and kept as failed after a restart", async () => {
    host.addAvd("Pixel");
    const script = { registerAfterMs: 1_000, bootAfterMs: null, exitAfterMs: 20_000 };
    host.nextLaunch = script;
    const fresh = await failure(() => acquire({ avd: "Pixel" }));
    assert.ok(fresh.seconds <= 32, `took ${fresh.seconds} s`);
    assert.deepEqual([fresh.details.leaseKept, fresh.details.exited, records()], [false, true, []]);
    const lease = await acquire({ avd: "Pixel" });
    host.nextLaunch = script;
    const restarted = await failure(() => engine.restart({ lease: lease.lease }));
    assert.deepEqual([restarted.details.leaseKept, restarted.details.exited, restarted.details.recover], [true, true, undefined]);
    assert.equal(record("Pixel").state, "failed");
    assert.equal((await engine.restart({ lease: lease.lease })).lease, lease.lease);
  });

  test("keeps waiting while anything of the launch may still run", async () => {
    for (const left of ["a group member", "the AVD in another group"]) {
      host = new FakeLeaseHost();
      engine = new LeaseEngine({ host, store, containment: { covers: async () => true } as unknown as ContainmentAllowlist, avdHome: "/avds" });
      host.addAvd("Pixel");
      host.nextLaunch = { registerAfterMs: null, bootAfterMs: null };
      host.at(1_000, () => {
        const qemu = host.emulator("emulator-5554")!.process;
        host.kill(host.launches[0].pid);
        if (left !== "a group member") qemu.pgid = qemu.pid;
      });
      const { details: got, seconds } = await failure(() => acquire({ avd: "Pixel", bootTimeoutSeconds: 60 }), "EMULATOR_BOOT_TIMEOUT");
      assert.ok(seconds >= 60, `${left}: gave up after ${seconds} s`);
      assert.deepEqual([got.exited, host.signals], [undefined, []], left);
      // Nobody else gets the AVD: the record blocks it, or the emulator itself does.
      const another = await failure(() => acquire({ avd: "Pixel" }), left === "a group member" ? "LEASE_HELD" : "LEASE_RUNNING_UNLEASED");
      assert.ok(another.seconds < 5);
      for (const stored of store.read().records) store.remove(stored.file);
    }
  });

  test("one look that finds nothing, or a look that fails, is not an exit", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { registerAfterMs: 12_000, bootAfterMs: 15_000 };
    // Out of sight for one poll only.
    host.at(2_000, () => { const all = host.processes; host.processes = []; host.at(2_000, () => { host.processes = all; }); });
    assert.equal((await acquire({ avd: "Pixel" })).avd, "Pixel");
    for (const broken of ["psFails", "procinfoFails", "adbFails"] as const) {
      const name = `Pixel_${broken}`;
      host.addAvd(name);
      host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
      host.at(500, () => { host[broken] = true; });
      const { details: got, seconds } = await failure(() => acquire({ avd: name, bootTimeoutSeconds: 40 }), "EMULATOR_BOOT_TIMEOUT");
      assert.ok(seconds >= 40, `${broken}: gave up after ${seconds} s`);
      assert.equal(got.exited, undefined);
      assert.deepEqual([record(name).state, got.log !== undefined], ["failed", true]);
      host[broken] = false;
    }
  });

  test("a stranger with the launch's PID is not signaled", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
    host.at(1_500, () => {
      const stranger = host.spawnProcess("/usr/bin/other", "/usr/bin/other");
      stranger.pid = host.launches[0].pid;
      stranger.pgid = 1;
    });
    const { details: got } = await failure(() => acquire({ avd: "Pixel" }));
    assert.equal(got.exited, true);
    assert.equal((await engine.recover({ avd: "Pixel" })).recovered, true);
    assert.deepEqual([host.signals, host.kills], [[], []]);
    assert.ok(host.processes.some((p) => p.args === "/usr/bin/other"));
  });

  test("a record another operation replaced or is stopping is left to it", async () => {
    host.addAvd("Pixel");
    const path = join(root, "leases", "Pixel.json");
    let change = (saved: Record<string, unknown>): Record<string, unknown> => ({ ...saved, id: "0ddba11a" });
    const during = () => {
      host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
      host.at(1_500, () => { writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>))); });
      return acquire({ avd: "Pixel" });
    };
    await failure(during, "LEASE_NOT_FOUND");
    assert.deepEqual([record("Pixel").id, record("Pixel").state], ["0ddba11a", "booting"]);
    rmSync(path);
    change = (saved) => withState(saved as unknown as LeaseFileRecord, "stopping", { stoppingSince: new Date(host.now()).toISOString() }) as unknown as Record<string, unknown>;
    const { details: got } = await failure(during);
    assert.deepEqual([got.exited, record("Pixel").state], [true, "stopping"]);
  });

  for (const [other, act] of [
    ["release", (lease: string) => engine.release({ lease })],
    ["release --stop", (lease: string) => engine.release({ lease, stop: true })],
    ["restart", (lease: string) => engine.restart({ lease })],
  ] as const) {
    test(`a ${other} during the boot leaves a record whose hint works`, async () => {
      for (const outcome of ["exits", "hangs"] as const) {
        for (const covered of [false, true]) {
          if (covered) contained();
          else engine = new LeaseEngine({ host, store, containment: new ContainmentAllowlist([]), avdHome: "/avds" });
          const avd = `Pixel_${outcome}_${covered}`;
          host.addAvd(avd);
          host.nextLaunch = { registerAfterMs: null, bootAfterMs: null, ...(outcome === "exits" ? { exitAfterMs: 4_000 } : {}) };
          const sleep = host.sleep.bind(host);
          host.sleep = async (ms) => {
            host.sleep = sleep;
            await rejects(act(record(avd).id), "LEASE_NOT_GONE");
            await sleep(ms);
          };
          const { details: got } = await failure(() => acquire({ avd, bootTimeoutSeconds: 30 }), outcome === "exits" ? "EMULATOR_START_FAILED" : "EMULATOR_BOOT_TIMEOUT");
          const only = outcome === "hangs" || !covered;
          assert.deepEqual([record(avd).state, got.leaseKept, got.recover], ["failed", true, only ? true : undefined], avd);
          if (only) assert.equal((await engine.recover({ avd })).recovered, true);
          else await engine.restart({ lease: got.lease as string });
        }
      }
    });
  }

  test("a starter that is killed after the exit leaves a record that recover clears", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
    const sleep = host.sleep.bind(host);
    host.sleep = async () => { throw new Error("killed"); };
    await assert.rejects(acquire({ avd: "Pixel", ttlSeconds: 60 }), /killed/);
    host.sleep = sleep;
    assert.equal(record("Pixel").state, "booting");
    host.advance(61_000);
    assert.equal((await engine.recover({ avd: "Pixel" })).recovered, true);
  });

  test("a barrier that waiting cannot pass does not hold the lock", async () => {
    host.addAvd("Pixel");
    host.nextLaunch = { exitAfterMs: 1_000, registerAfterMs: null };
    await failure(() => acquire({ avd: "Pixel" }));
    const { seconds } = await failure(() => acquire({ avd: "Pixel", reclaim: true }), "LEASE_NOT_GONE");
    assert.ok(seconds < 5, `took ${seconds} s`);
  });
});

test("check returns the boot it verified, and still refuses a later one", async () => {
  host.addAvd("Pixel");
  const lease = await acquire({ avd: "Pixel" });
  assert.equal((await engine.check({ lease: lease.lease }) as { bootId?: string }).bootId, host.emulator(lease.serial)!.bootId);
  host.emulator(lease.serial)!.bootId = host.newBootId();
  await rejects(engine.check({ lease: lease.lease }), "LEASE_REBOOTED");
});
