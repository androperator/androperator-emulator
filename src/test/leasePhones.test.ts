// Phone leases and holds (docs/lease-states.md, "Phones") through the public API on a
// simulated host. The host throws if a phone is contacted while the fleet lock is held.
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as pkg from "../index.js";
import { getDefaultRuntimeConfig, type RuntimeConfig } from "../index.js";
import { ContainmentAllowlist } from "../lease/containment.js";
import { LeaseEngine } from "../lease/engine.js";
import { parsePhoneRecord } from "../lease/records.js";
import { LeaseStore } from "../lease/store.js";
import { FakeLeaseHost } from "./fakes/FakeLeaseHost.js";
import { FakeProcessRunner } from "./fakes/FakeProcessRunner.js";
import { blockPackagedBackend, useSupportedBackend, useUnleasedBackend } from "./fakes/leaseBackends.js";

const S22 = "R5CTEST0001";
const WIFI = "adb-R5CTEST0001-ab cd._adb-tls-connect._tcp";
let root: string;
let host: FakeLeaseHost;
let config: RuntimeConfig;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "lease-phones-"));
  host = new FakeLeaseHost();
  useSupportedBackend(new LeaseEngine({ host, store: new LeaseStore(root), containment: new ContainmentAllowlist([]), avdHome: "/avds" }));
  new LeaseStore(root).ensure();
  config = getDefaultRuntimeConfig({ runner: new FakeProcessRunner(), adb: async () => ({ code: 0, stdout: "", stderr: "" }), adbEndpoint: "tcp:127.0.0.1:5037" });
});
afterEach(() => {
  blockPackagedBackend();
  rmSync(root, { recursive: true, force: true });
});

async function rejects(promise: Promise<unknown>, code: string): Promise<{ message: string; details: Record<string, any> }> {
  try {
    await promise;
  } catch (error) {
    assert.equal((error as { code: string }).code, code, JSON.stringify(error));
    return error as { message: string; details: Record<string, any> };
  }
  assert.fail(`expected ${code}`);
}
const owner = { label: "me", worktree: null, host: "test-mac" };
const acquire = (request: Partial<pkg.PhoneLeaseAcquireRequest> = {}) => pkg.acquirePhoneLease(config, { phone: S22, purpose: "test", owner, ...request });
const files = () => readdirSync(join(root, "phones"));
const saved = (phone = S22) => JSON.parse(readFileSync(join(root, "phones", `${phone}.json`), "utf8"));
const row = async (phone = S22) => (await pkg.leaseStatus(config)).phones.find((p) => p.phone === phone);

describe("phone leases", () => {
  test("one phone on USB and Wi-Fi is one lease, whichever name is used", async () => {
    host.addPhone(S22);
    host.addPhone(S22, { serial: WIFI });
    const lease = await acquire({ phone: WIFI });
    assert.deepEqual([lease.phone, lease.serial, lease.transports, lease.model, lease.expiresInSeconds, lease.reclaimed], [S22, WIFI, [S22, WIFI], "SM-S901E", 3600, null]);
    assert.equal((await rejects(acquire(), "LEASE_HELD")).details.holder.lease, lease.lease);
    // The cable is pulled: the lease still holds the phone, on the name that works now.
    host.phones = host.phones.filter((p) => p.serial === WIFI);
    assert.equal((await pkg.checkLease(config, { lease: lease.lease })).serial, WIFI);
    const released = await pkg.releaseLease(config, { lease: lease.lease });
    assert.deepEqual(released, { released: lease.lease, phone: S22 });
    assert.deepEqual(files(), []);
  });

  test("leasing only ever reads the phone", async () => {
    host.addPhone(S22);
    const { lease } = await acquire();
    await pkg.checkLease(config, { lease });
    await pkg.renewLease(config, { lease });
    await pkg.leaseStatus(config);
    await pkg.holdPhone(config, { phone: S22 });
    await pkg.unholdPhone(config, { phone: S22 });
    assert.ok(host.phoneCommands.length > 0);
    for (const command of host.phoneCommands) assert.match(command, /^(getprop [\w.]+; )+cat \/proc\/sys\/kernel\/random\/boot_id$/);
    assert.deepEqual([host.kills, host.launches], [[], []]);
  });

  test("a reboot or a disconnect does not end a lease, but check needs the phone", async () => {
    const phone = host.addPhone(S22);
    const { lease } = await acquire();
    phone.bootId = "another-boot";
    assert.equal((await pkg.checkLease(config, { lease })).lease, lease);
    host.phones = [];
    await rejects(pkg.checkLease(config, { lease }), "PHONE_NOT_CONNECTED");
    assert.equal((await pkg.renewLease(config, { lease, ttlSeconds: 60 })).expiresInSeconds, 60);
    assert.deepEqual([(await row())!.state, (await row())!.serial], ["leased", null]);
    await pkg.releaseLease(config, { lease });
  });

  test("check rests on the record as it is after the phone was read", async () => {
    host.addPhone(S22);
    const { lease } = await acquire();
    const shell = host.shell.bind(host);
    host.shell = async (serial, command) => {
      host.shell = shell;
      await pkg.releaseLease(config, { lease });
      return shell(serial, command);
    };
    await rejects(pkg.checkLease(config, { lease }), "LEASE_NOT_FOUND");
  });

  test("an expired or abandoned lease is taken over only with reclaim", async () => {
    host.addPhone(S22);
    const first = await acquire({ ttlSeconds: 60 });
    await host.sleep(120_000);
    await rejects(pkg.checkLease(config, { lease: first.lease }), "LEASE_EXPIRED");
    assert.equal((await row())!.state, "stale");
    assert.equal((await rejects(acquire(), "LEASE_HELD")).details.holder.staleReason, "expired");
    const second = await acquire({ reclaim: true, owner: { ...owner, worktree: "/gone" } });
    assert.equal(second.reclaimed, first.lease);
    await rejects(pkg.renewLease(config, { lease: first.lease }), "LEASE_NOT_FOUND");
    assert.equal((await rejects(acquire(), "LEASE_HELD")).details.holder.staleReason, "owner worktree deleted");
    // Reclaim never takes a live lease.
    const third = await acquire({ reclaim: true });
    assert.equal((await rejects(acquire({ reclaim: true }), "LEASE_HELD")).details.holder.lease, third.lease);
  });

  test("waiting takes the phone when it is released, without touching it meanwhile", async () => {
    host.addPhone(S22);
    const first = await acquire();
    host.phoneCommands = [];
    const sleep = host.sleep.bind(host);
    let polls = 0;
    host.sleep = async (ms) => {
      await sleep(ms);
      if (++polls === 3) {
        assert.equal(host.phoneCommands.length, 1, "only the first lookup read the phone");
        await pkg.releaseLease(config, { lease: first.lease });
        host.phones = [];
      }
      if (polls === 5) host.addPhone(S22, { serial: WIFI }); // it comes back over Wi-Fi
    };
    const second = await acquire({ waitSeconds: 600 });
    assert.deepEqual([second.serial, polls], [WIFI, 5]);
    host.sleep = sleep;
    await rejects(acquire({ waitSeconds: 30 }), "LEASE_HELD");
  });

  test("two callers that both found the phone free: one gets it", async () => {
    host.addPhone(S22);
    // The second caller claims the phone while the first is still reading it.
    const shell = host.shell.bind(host);
    let reads = 0;
    let winner = "";
    host.shell = async (serial, command) => {
      if (++reads === 2) winner = (await acquire({ purpose: "second" })).lease;
      return shell(serial, command);
    };
    assert.equal((await rejects(acquire(), "LEASE_HELD")).details.holder.lease, winner);
    assert.deepEqual([files().length, saved().purpose], [1, "second"]);
  });

  test("phones that cannot be told apart, named or read are refused", async () => {
    await rejects(acquire(), "PHONE_NOT_CONNECTED");
    const phone = host.addPhone(S22, { state: "unauthorized" });
    assert.deepEqual((await rejects(acquire(), "PHONE_NOT_CONNECTED")).details.unreadable, [{ serial: S22, reason: "unauthorized" }]);
    phone.state = "device";
    // A second device with the same factory serial, or one phone whose boot ID is unreadable.
    const twin = host.addPhone(S22, { serial: "10.0.0.5:5555", bootId: "other-boot" });
    await rejects(acquire(), "PHONE_UNIDENTIFIED");
    twin.bootId = "";
    await rejects(acquire(), "PHONE_UNIDENTIFIED");
    // An ADB name that is also another phone's hardware serial.
    twin.hardware = "OTHER";
    twin.serial = "X1";
    host.addPhone("X1", { serial: "usb-9" });
    await rejects(acquire({ phone: "X1" }), "PHONE_UNIDENTIFIED");
    host.addPhone("", { serial: "blank" });
    host.addPhone("../up", { serial: "slash" });
    await rejects(acquire({ phone: "blank" }), "PHONE_UNIDENTIFIED");
    await rejects(acquire({ phone: "slash" }), "PHONE_UNIDENTIFIED");
    await rejects(acquire({ phone: "emulator-5554" }), "INVALID_ARGUMENT");
    host.addPhone("EMULATOR1", { serial: "10.0.0.6:5555", qemu: "1" });
    await rejects(acquire({ phone: "10.0.0.6:5555" }), "INVALID_ARGUMENT");
    assert.deepEqual(files(), []);
  });

  for (const [how, extra] of [["offline", { state: "offline" }], ["unauthorized", { state: "unauthorized" }], ["silent", { hung: true }]] as const) {
    test(`a phone is still found by hardware serial over Wi-Fi while its cable is ${how}`, async () => {
      const usb = host.addPhone(S22, extra);
      host.addPhone(S22, { serial: WIFI });
      const lease = await acquire();
      assert.deepEqual([lease.phone, lease.serial], [S22, WIFI]);
      assert.equal((await rejects(acquire(), "LEASE_HELD")).details.holder.lease, lease.lease);
      assert.equal((await pkg.holdPhone(config, { phone: S22 })).ended?.lease, lease.lease);
      // Named by a connection that does not answer, and found by no other: refused.
      usb.serial = "usb-other";
      await rejects(acquire({ phone: "usb-other" }), "PHONE_NOT_CONNECTED");
    });
  }

  test("a phone that does not answer neither blocks nor hides the others", async () => {
    host.addPhone("HUNG", { hung: true });
    host.addPhone(S22);
    const { lease } = await acquire();
    const status = await pkg.leaseStatus(config);
    assert.deepEqual(status.phones.map((p) => [p.phone, p.state, p.holder?.lease]), [[S22, "leased", lease]]);
    assert.deepEqual(status.unidentified, [{ serial: "HUNG", reason: "timed out" }]);
  });

  test("emulator commands refuse a phone lease, and phone checks refuse other devices", async () => {
    host.addPhone(S22);
    host.addPhone("OTHER");
    const { lease } = await acquire();
    assert.equal((await rejects(pkg.restartLease(config, { lease }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    assert.equal((await rejects(pkg.releaseLease(config, { lease, stop: true }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    assert.equal((await rejects(pkg.stopEmulator(config, { serial: "emulator-5554", lease }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    host.addAvd("Pixel");
    assert.equal((await rejects(pkg.startEmulator(config, { name: "Pixel", lease }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    assert.deepEqual(host.launches, []);
    assert.equal((await rejects(pkg.pinTarget(config, { lease }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    assert.equal((await rejects(pkg.checkLease(config, { lease, serial: "OTHER" }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    assert.equal((await rejects(pkg.checkLease(config, { lease, avds: ["Pixel"] }), "LEASE_WRONG_DEVICE")).details.phone, S22);
    assert.equal((await pkg.checkLease(config, { lease, serial: S22 })).lease, lease);
  });

  test("a second ADB server sees the same lease", async () => {
    host.addPhone(S22);
    const { lease } = await acquire();
    host.endpoint = { key: "tcp:127.0.0.1:5039", port: 5039 };
    assert.equal((await pkg.checkLease(config, { lease })).lease, lease);
    await rejects(acquire(), "LEASE_HELD");
  });

  test("a corrupt phone record blocks that phone only, and status names the file", async () => {
    host.addPhone(S22);
    host.addPhone("OTHER");
    const file = join(root, "phones", `${S22}.json`);
    writeFileSync(file, "{");
    assert.equal((await rejects(acquire(), "LEASE_CORRUPT_RECORD")).details.file, file);
    await rejects(pkg.holdPhone(config, { phone: S22 }), "LEASE_CORRUPT_RECORD");
    assert.deepEqual([(await row())!.state, (await row())!.recordFile], ["corrupt", file]);
    await acquire({ phone: "OTHER" });
    await rejects(pkg.setLeaseMaintenance(config, true, { requireEmpty: true }), "LEASE_NOT_EMPTY");
  });

  test("serials that differ only in letter case never share a file", async () => {
    host.addPhone(S22);
    host.addPhone(S22.toLowerCase());
    await acquire();
    await rejects(acquire({ phone: S22.toLowerCase() }), "PHONE_UNIDENTIFIED");
    assert.equal(saved().phone, S22);
  });

  test("leases are refused where they are unsupported", async () => {
    useUnleasedBackend();
    await rejects(acquire(), "LEASE_UNSUPPORTED_PLATFORM");
    await rejects(pkg.holdPhone(config, { phone: S22 }), "LEASE_UNSUPPORTED_PLATFORM");
  });
});

describe("holds", () => {
  test("a hold ends the live lease, names whose it was, and keeps every lease off", async () => {
    host.addPhone(S22);
    const first = await acquire();
    const held = await pkg.holdPhone(config, { phone: S22, note: "Chris is using it" });
    assert.deepEqual([held.ended?.lease, held.ended?.owner.label, held.ended?.purpose], [first.lease, "me", "test"]);
    for (const operation of [() => acquire(), () => acquire({ reclaim: true }), () => acquire({ waitSeconds: 600 }), () => pkg.checkLease(config, { lease: first.lease }),
      () => pkg.renewLease(config, { lease: first.lease }), () => pkg.releaseLease(config, { lease: first.lease })]) {
      assert.equal((await rejects(operation(), "PHONE_ON_HOLD")).details.note, "Chris is using it");
    }
    const status = (await row())!;
    assert.deepEqual([status.state, status.holder, status.hold?.endedLease], ["hold", null, first.lease]);
    assert.deepEqual(await pkg.unholdPhone(config, { phone: S22 }), { phone: S22, removed: true });
    await rejects(pkg.renewLease(config, { lease: first.lease }), "LEASE_NOT_FOUND");
    await acquire();
  });

  test("holding again keeps its start and the lease it ended; the phone may be away", async () => {
    host.addPhone(S22);
    const first = await acquire();
    const held = await pkg.holdPhone(config, { phone: S22, note: "mine" });
    host.phones = [];
    await host.sleep(60_000);
    const again = await pkg.holdPhone(config, { phone: S22 });
    assert.deepEqual([again.since, again.note, again.ended, saved().endedLease], [held.since, "mine", null, first.lease]);
    assert.equal((await row())!.state, "hold");
    assert.equal((await pkg.unholdPhone(config, { phone: S22 })).removed, true);
    await rejects(pkg.holdPhone(config, { phone: S22 }), "PHONE_NOT_CONNECTED");
  });

  test("unhold never removes a lease", async () => {
    host.addPhone(S22);
    const { lease } = await acquire();
    assert.deepEqual(await pkg.unholdPhone(config, { phone: S22 }), { phone: S22, removed: false });
    assert.equal(saved().id, lease);
  });

  test("maintenance refuses new phone leases, lets holders and holds through, and counts only leases as use", async () => {
    host.addPhone(S22);
    host.addPhone("OTHER");
    const { lease } = await acquire();
    await rejects(pkg.setLeaseMaintenance(config, true, { requireEmpty: true }), "LEASE_NOT_EMPTY");
    await pkg.setLeaseMaintenance(config, true);
    await rejects(acquire({ phone: "OTHER" }), "LEASE_MAINTENANCE");
    await pkg.checkLease(config, { lease });
    await pkg.renewLease(config, { lease });
    await pkg.holdPhone(config, { phone: S22 });
    await pkg.setLeaseMaintenance(config, false);
    assert.deepEqual(await pkg.setLeaseMaintenance(config, true, { requireEmpty: true }), { maintenance: true });
  });
});

describe("the Desktop Head Unit", () => {
  /** Runs DHU against `serial`; resolves whether its process started. */
  async function headUnit(serial: string, lease?: string): Promise<boolean> {
    const sdkRoot = mkdtempSync(join(root, "sdk-"));
    mkdirSync(join(sdkRoot, "extras/google/auto"), { recursive: true });
    writeFileSync(join(sdkRoot, "extras/google/auto/desktop-head-unit"), "fixture", { mode: 0o700 });
    const runner = new FakeProcessRunner();
    for (const stdout of ["device", "41234", ""]) runner.queueResult({ code: 0, stdout, stderr: "" });
    let started = false;
    runner.spawn = () => {
      started = true;
      const child = new EventEmitter();
      queueMicrotask(() => child.emit("close", 0));
      return child;
    };
    const dhu = getDefaultRuntimeConfig({ sdkRoot, runner, adbEndpoint: "tcp:127.0.0.1:5037" });
    try {
      await pkg.runDesktopHeadUnit(dhu, serial, undefined, { lease });
      return started;
    } catch (error) {
      assert.equal(started, false);
      assert.ok(!runner.calls.some((call) => call.args.includes("forward")), "nothing was sent to a refused phone");
      throw error;
    }
  }

  test("runs on a free phone, for the lease holder, and never on a held or someone else's phone", async () => {
    host.addPhone(S22);
    host.addPhone(S22, { serial: "10.0.0.5:5555" });
    host.addPhone("OTHER");
    assert.equal(await headUnit(S22), true);
    const { lease } = await acquire();
    const other = await acquire({ phone: "OTHER" });
    assert.equal((await rejects(headUnit("10.0.0.5:5555"), "LEASE_HELD")).details.holder.lease, lease);
    assert.equal(await headUnit("10.0.0.5:5555", lease), true);
    await rejects(headUnit(S22, other.lease), "LEASE_WRONG_DEVICE");
    await pkg.holdPhone(config, { phone: S22 });
    await rejects(headUnit(S22), "PHONE_ON_HOLD");
    await rejects(headUnit(S22, lease), "PHONE_ON_HOLD");
    await rejects(headUnit(S22, other.lease), "PHONE_ON_HOLD");
    await pkg.unholdPhone(config, { phone: S22 });
    await rejects(headUnit(S22, lease), "LEASE_NOT_FOUND");
    await host.sleep(3_600_000);
    await rejects(headUnit("OTHER", other.lease), "LEASE_EXPIRED");
  });

  test("a phone whose record cannot be looked up is refused, and only the named phone is read", async () => {
    const phone = host.addPhone(S22, { hung: true });
    host.addPhone("OTHER");
    await rejects(headUnit(S22), "PHONE_NOT_CONNECTED");
    phone.hung = false;
    host.phoneCommands = [];
    await headUnit(S22);
    assert.equal(host.phoneCommands.length, 1);
    // A phone without a usable hardware serial can have no record, so nothing holds it.
    host.addPhone("", { serial: "blank" });
    assert.equal(await headUnit("blank"), true);
  });

  test("on an emulator, checks the lease it is given", async () => {
    host.addAvd("Pixel");
    const { lease, serial } = await pkg.acquireLease(config, { avd: "Pixel", purpose: "test", owner });
    assert.equal(await headUnit(serial, lease), true);
    assert.equal(await headUnit(serial), true);
    await rejects(headUnit("emulator-5580", lease), "LEASE_WRONG_DEVICE");
  });

  test("refuses an emulator's lease on a phone without calling that lease ended", async () => {
    host.addAvd("Pixel");
    host.addPhone(S22);
    const { lease, serial } = await pkg.acquireLease(config, { avd: "Pixel", purpose: "test", owner });
    const error = await rejects(headUnit(S22, lease), "LEASE_WRONG_DEVICE");
    assert.deepEqual([error.details.avd, error.details.serial, error.details.phone], ["Pixel", serial, undefined]);
    await rejects(headUnit(S22, "0123abcd"), "LEASE_NOT_FOUND");
  });

  test("tells a holder who forgot --lease how to use its own lease", async () => {
    host.addPhone(S22);
    await acquire();
    const hint = pkg.errorHint({ code: "LEASE_HELD", ...(await rejects(headUnit(S22), "LEASE_HELD")) })!;
    assert.match(hint, /If the lease is your own.*dhu-start.*--lease/s);
    assert.doesNotMatch(hint, /^Another task holds/);
  });

  test("takes every serial that a lease reports, also a Wi-Fi name with a space", async () => {
    host.addPhone(S22, { serial: WIFI });
    const { lease, serial } = await acquire();
    assert.equal(serial, WIFI);
    assert.equal(await headUnit(serial, lease), true);
  });

  test("never offers the hardware serial of a phone on Wi-Fi as the serial dhu-start needs", async () => {
    host.addPhone(S22, { serial: "10.0.0.5:5555" });
    const { lease } = await acquire();
    const hint = pkg.errorHint({ code: "LEASE_HELD", ...(await rejects(headUnit("10.0.0.5:5555"), "LEASE_HELD")) })!;
    assert.doesNotMatch(hint, new RegExp(`dhu-start ${S22}`));
    assert.match(hint, /lease check --lease ID.*current serial.*dhu-start SERIAL --lease ID/s);
    assert.equal((await pkg.checkLease(config, { lease })).serial, "10.0.0.5:5555");
  });

  test("runs unleased where leases are unsupported, and refuses a lease ID there", async () => {
    useUnleasedBackend();
    assert.equal(await headUnit(S22), true);
    await rejects(headUnit(S22, "0123abcd"), "LEASE_UNSUPPORTED_PLATFORM");
  });
});

test("phone records are validated strictly", () => {
  const lease = { schema: 2, kind: "phone", id: "0123abcd", phone: S22, model: null, owner, purpose: "p", acquiredAt: "2026-12-22T00:00:00.000Z", expiresAt: "2026-12-22T01:00:00.000Z" };
  const hold = { schema: 2, kind: "hold", phone: S22, model: "SM", note: null, createdAt: "2026-12-22T00:00:00.000Z", endedLease: null };
  const parse = (value: unknown, name = S22) => parsePhoneRecord(JSON.stringify(value), name, "f").kind;
  assert.deepEqual([parse(lease), parse(hold)], ["phone", "hold"]);
  for (const bad of [{ ...lease, extra: 1 }, { ...lease, id: "idle-0123abcd" }, { ...lease, purpose: "" }, { ...lease, expiresAt: "soon" }, { ...lease, schema: 1 },
    { ...lease, phone: "OTHER" }, { ...hold, endedLease: "x" }, { ...hold, kind: "lease" }, { ...hold, note: 3 }, []]) assert.equal(parse(bad), "corrupt", JSON.stringify(bad));
  assert.equal(parse({ ...lease, phone: ".." }, ".."), "corrupt");
});

test("a fresh lease root has no phone records and answers for unknown leases", async () => {
  rmSync(root, { recursive: true });
  assert.equal(existsSync(root), false);
  assert.equal(new LeaseStore(root).readPhones().records.length, 0);
});
