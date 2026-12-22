// The public API's dispatch (docs/lease-protocol.md "Library API (0.4.0)"): on a
// supported Mac every lifecycle export goes through the lease engine and nothing reaches
// the configured runner or ADB adapter except starting the ADB server; elsewhere the
// same calls run unleased; the public surface is exactly scripts/public-exports.json.
import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as pkg from "../index.js";
import { getDefaultRuntimeConfig, type RuntimeConfig } from "../index.js";
import type { ProcessResult } from "../processRunner.js";
import { probeHelper } from "../lease/backend.js";
import { ContainmentAllowlist } from "../lease/containment.js";
import { discoverAvds, leaseAvdHome, sdkFilesConsistent } from "../lease/discovery.js";
import { LeaseEngine } from "../lease/engine.js";
import { LeaseStore } from "../lease/store.js";
import { FakeLeaseHost } from "./fakes/FakeLeaseHost.js";
import { FakeProcessRunner } from "./fakes/FakeProcessRunner.js";
import { blockPackagedBackend, useSupportedBackend, useUnleasedBackend } from "./fakes/leaseBackends.js";

const ok = (stdout = ""): ProcessResult => ({ code: 0, stdout, stderr: "" });

/** Answers by command instead of by queue order, and records every call. */
class ScriptedRunner extends FakeProcessRunner {
  onRun: ((args: string[]) => void) | null = null;
  constructor(private readonly respond: (command: string, args: string[]) => ProcessResult | undefined) { super(); }
  override async run(command: string, args: string[]): Promise<ProcessResult> {
    this.calls.push({ command, args });
    this.onRun?.(args);
    const result = this.respond(command, args);
    if (!result) throw new Error(`Unexpected command in fake: ${command} ${args.join(" ")}`);
    return result;
  }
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

const image = "system-images;android-35;google_apis;arm64-v8a";

describe("public surface", () => {
  test("the package exports exactly the classified list", () => {
    const listed = Object.keys((JSON.parse(readFileSync(resolve("scripts/public-exports.json"), "utf8")) as { exports: Record<string, string> }).exports).sort();
    assert.deepEqual(Object.keys(pkg).sort(), listed);
    for (const removed of ["startAvd", "stopAvd", "runAndroidSdkTool", "spawnEmulator", "setLeaseBackendForTests"]) assert.equal(removed in pkg, false, removed);
  });
});

describe("on a supported Mac", () => {
  let root: string;
  let avds: string;
  let host: FakeLeaseHost;
  let engine: LeaseEngine;
  let runner: ScriptedRunner;
  let adapterCalls: string[][];
  let config: RuntimeConfig;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "lease-api-root-"));
    avds = mkdtempSync(join(tmpdir(), "lease-api-avds-"));
    host = new FakeLeaseHost();
    const store = new LeaseStore(root);
    store.ensure();
    engine = new LeaseEngine({ host, store, containment: new ContainmentAllowlist([]), avdHome: avds });
    useSupportedBackend(engine);
    runner = new ScriptedRunner((_command, args) => {
      if (args.at(-1) === "start-server") return ok();
      if (args[0] === "--list_installed") return ok(`${image} | 1 | installed`);
      return undefined;
    });
    adapterCalls = [];
    const avdmanagerPath = join(root, "avdmanager");
    writeFileSync(avdmanagerPath, "#!/bin/sh\n", { mode: 0o755 });
    config = getDefaultRuntimeConfig({ runner, avdmanagerPath, adbEndpoint: "tcp:127.0.0.1:5037" });
  });
  afterEach(() => {
    blockPackagedBackend();
    rmSync(root, { recursive: true, force: true });
    rmSync(avds, { recursive: true, force: true });
  });

  /** An AVD whose directory exists on disk, so storage edits can write its config. */
  const addAvd = (name: string) => {
    const path = join(avds, `${name}.avd`);
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, "config.ini"), "hw.device.name=pixel_7\n");
    return host.addAvd(name, { path });
  };
  /** Calls that would launch, stop or modify an emulator or AVD outside the engine. */
  const bypasses = () => runner.calls.filter((call) => call.command === config.emulatorPath
    || (call.command === config.avdmanagerPath && ["create", "delete", "move"].includes(call.args[0]))
    || call.args.includes("emu") || call.args.some((arg) => arg.includes("settings put")));

  test("every lifecycle export runs through the engine and none reaches the runner", async () => {
    addAvd("Pixel");
    const started = await pkg.startEmulator(config, { name: "Pixel", headless: true });
    assert.deepEqual([started.booted, started.started], [true, true]);
    assert.equal(host.launches.length, 1);
    const target = await pkg.pinTarget(config, { handle: started.handle! });
    await pkg.writeDeviceSetting(config, target, { namespace: "global", key: "stay_on_while_plugged_in", value: "7" });
    assert.equal(host.emulator(started.serial)!.settings["global/stay_on_while_plugged_in"], "7");
    assert.deepEqual(await pkg.stopEmulator(config, { serial: started.serial }), { avdName: "Pixel", serial: started.serial, stopped: true });
    assert.deepEqual(host.kills, [started.serial]);

    await pkg.setAvdDataPartitionSize(config, "Pixel", "24GB");
    assert.match(readFileSync(join(avds, "Pixel.avd", "config.ini"), "utf8"), /disk.dataPartition.size=24G/);

    host.sdkEffect = (_program, args) => {
      if (args[0] === "create") addAvd(args[args.indexOf("--name") + 1]);
      if (args[0] === "delete") host.avdList = host.avdList.filter((a) => a.name !== args[args.indexOf("--name") + 1]);
    };
    await pkg.createAvd(config, { name: "Fresh", systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G" });
    assert.match(readFileSync(join(avds, "Fresh.avd", "config.ini"), "utf8"), /disk.dataPartition.size=12G/);
    await pkg.deleteAvd(config, "Fresh");
    assert.deepEqual(host.sdkCommands.map((args) => args[0]), ["create", "delete"]);

    assert.deepEqual(bypasses(), []);
    assert.ok(runner.calls.every((call) => call.args.at(-1) === "start-server" || call.args[0] === "--list_installed"), JSON.stringify(runner.calls));
  });

  test("guarded create, delete and storage start the ADB server before any lock section", async () => {
    addAvd("Pixel");
    host.sdkEffect = (_program, args) => {
      if (args[0] === "create") addAvd(args[args.indexOf("--name") + 1]);
      if (args[0] === "delete") host.avdList = host.avdList.filter((a) => a.name !== args[args.indexOf("--name") + 1]);
    };
    const serverStarts = () => runner.calls.filter((call) => call.args.at(-1) === "start-server").length;
    const operations: [string, () => Promise<unknown>][] = [
      ["storage", () => pkg.setAvdDataPartitionSize(config, "Pixel", "24G")],
      ["create", () => pkg.createAvd(config, { name: "Fresh", systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G" })],
      ["delete", () => pkg.deleteAvd(config, "Fresh")],
    ];
    for (const [name, operation] of operations) {
      const before = serverStarts();
      runner.onRun = (args) => { if (args.at(-1) === "start-server") assert.equal(host.locked, false, `${name}: server started inside a lock section`); };
      await operation();
      assert.equal(serverStarts(), before + 1, name);
    }
  });

  test("create of an existing AVD refuses before any download", async () => {
    const previous = process.env.ANDROID_AVD_HOME;
    process.env.ANDROID_AVD_HOME = avds;
    try {
      addAvd("Pixel");
      writeFileSync(join(avds, "Pixel.ini"), `path=${join(avds, "Pixel.avd")}\ntarget=android-35\n`);
      await rejects(pkg.createAvd(config, { name: "Pixel", systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G" }), "ANDROID_AVD_ALREADY_EXISTS");
      assert.deepEqual(runner.calls.filter((call) => call.command === config.sdkmanagerPath), []);
      assert.deepEqual(host.sdkCommands, []);
    } finally {
      if (previous === undefined) delete process.env.ANDROID_AVD_HOME; else process.env.ANDROID_AVD_HOME = previous;
    }
  });

  test("a create or replace the engine would refuse is refused before any download", async () => {
    addAvd("Pixel");
    const create = (name: string, replace: boolean) => pkg.createAvd(config, { name, systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G", replace, acceptLicenses: true });
    const nothingRan = (what: string) => {
      assert.deepEqual(runner.calls.filter((call) => call.command === config.sdkmanagerPath), [], what);
      assert.deepEqual(host.sdkCommands, [], what);
    };
    const lease = await pkg.acquireLease(config, { purpose: "test", avd: "Pixel" });
    await rejects(create("Pixel", true), "LEASE_HELD");
    nothingRan("replace of a leased AVD");
    await pkg.releaseLease(config, { lease: lease.lease });
    await rejects(create("Pixel", true), "EMULATOR_ALREADY_RUNNING");
    nothingRan("replace of a running AVD");
    await pkg.setLeaseMaintenance(config, true);
    await rejects(create("Fresh", false), "LEASE_MAINTENANCE");
    nothingRan("create during maintenance");
  });

  test("a failed avdmanager reports its own error, and the name stays usable", async () => {
    const create = () => pkg.createAvd(config, { name: "Fresh", systemImage: image, deviceProfile: "pixle_7", dataPartitionSize: "12G" });
    host.sdkExit = { exitCode: 1, stderr: "Error: Device pixle_7 not found" };
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await rejects(create(), "ANDROID_AVD_CREATE_FAILED")).message, "Error: Device pixle_7 not found");
    }
    addAvd("Pixel");
    host.sdkExit = { exitCode: 1, stderr: "Error: cannot delete" };
    assert.equal((await rejects(pkg.deleteAvd(config, "Pixel"), "EMULATOR_DELETE_FAILED")).message, "Error: cannot delete");
  });

  test("a half-removed AVD counts as existing: create refuses before any download, and a failed delete leaves its name usable", async () => {
    const previous = process.env.ANDROID_AVD_HOME;
    process.env.ANDROID_AVD_HOME = avds;
    host.pathExists = existsSync;
    useSupportedBackend(new LeaseEngine({ host, store: new LeaseStore(root), containment: new ContainmentAllowlist([]), avdHome: avds, sdkFilesConsistent: async (record) => sdkFilesConsistent(record, avds) }));
    try {
      writeFileSync(join(avds, "NoDirectory.ini"), `path=${join(avds, "NoDirectory.avd")}\n`);
      mkdirSync(join(avds, "NoIni.avd"));
      writeFileSync(join(avds, "NoIni.avd", "config.ini"), "abi.type=arm64-v8a\n");
      for (const name of ["NoDirectory", "NoIni"]) {
        assert.equal((await pkg.inspectConfiguredAvd(name)).exists, true);
        await rejects(pkg.createAvd(config, { name, systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G" }), "ANDROID_AVD_ALREADY_EXISTS");
      }
      assert.deepEqual([runner.calls.filter((call) => call.command === config.sdkmanagerPath), host.sdkCommands], [[], []]);

      host.sdkExit = { exitCode: 1, stderr: "Error: no Java runtime" };
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.equal((await rejects(pkg.deleteAvd(config, "NoDirectory"), "EMULATOR_DELETE_FAILED")).message, "Error: no Java runtime");
      }
      host.sdkExit = null;
      host.sdkEffect = () => rmSync(join(avds, "NoDirectory.ini"));
      await pkg.deleteAvd(config, "NoDirectory");

      // A command that breaks a whole AVD still keeps its record, with the tool's error.
      addAvd("Whole");
      writeFileSync(join(avds, "Whole.ini"), `path=${join(avds, "Whole.avd")}\n`);
      host.sdkEffect = () => { rmSync(join(avds, "Whole.ini")); host.sdkExit = { exitCode: 1, stderr: "Error: disk" }; };
      const error = await rejects(pkg.deleteAvd(config, "Whole"), "LEASE_NOT_GONE");
      assert.equal((error.details as { stderr: string }).stderr, "Error: disk");
    } finally {
      host.sdkExit = null;
      if (previous === undefined) delete process.env.ANDROID_AVD_HOME; else process.env.ANDROID_AVD_HOME = previous;
    }
  });

  test("an SDK tool found through PATH is run by its absolute path; a missing one is refused before any download", async () => {
    const previous = process.env.PATH;
    try {
      process.env.PATH = root;
      const programs: string[] = [];
      host.sdkEffect = (program) => { programs.push(program); addAvd("Fresh"); };
      const create = (avdmanagerPath: string) => pkg.createAvd({ ...config, avdmanagerPath }, { name: "Fresh", systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G" });
      await rejects(create("no-such-avdmanager"), "ANDROID_SDK_TOOL_MISSING");
      await rejects(create(join(root, "missing", "avdmanager")), "ANDROID_SDK_TOOL_MISSING");
      assert.deepEqual(runner.calls.filter((call) => call.command === config.sdkmanagerPath), []);
      await create("avdmanager");
      assert.deepEqual(programs, [join(root, "avdmanager")]);
    } finally {
      process.env.PATH = previous;
    }
  });

  test("recover still works when the ADB server cannot be started", async () => {
    addAvd("Pixel");
    const lease = await pkg.acquireLease(config, { purpose: "test", avd: "Pixel", ttlSeconds: 60 });
    await host.sleep(120_000);
    host.adbFails = true;
    const down = { ...config, adb: async () => ({ code: 1, stdout: "", stderr: "cannot start server" }) } as RuntimeConfig;
    await rejects(pkg.leaseStatus(down), "ADB_QUERY_FAILED");
    const error = await rejects(pkg.recoverLease(down, { avd: "Pixel" }), "ADB_QUERY_FAILED");
    assert.ok(host.signals.length > 0, "the recorded launch was signaled");
    assert.match(String(error.message), /cannot start server/);
    const details = error.details as { adbServer: string; recover: boolean; records: Array<{ id: string; code: string }> };
    assert.equal(details.adbServer, "cannot start server");
    assert.deepEqual(details.records.map(({ id, code }) => [id, code]), [[lease.lease, "LEASE_NOT_GONE"]]);
    host.adbFails = false;
    await host.sleep(6 * 60_000); // a stopping record becomes recoverable after five minutes
    assert.equal((await pkg.recoverLease(config, { avd: "Pixel" })).recovered, true);
  });

  test("a refusal that has nothing to do with ADB keeps its code when the server is down", async () => {
    addAvd("Pixel");
    const down = { ...config, adb: async () => ({ code: 1, stdout: "", stderr: "cannot start server" }) } as RuntimeConfig;
    const error = await rejects(pkg.recoverLease(down, { avd: "Pixel" }), "LEASE_NOT_FOUND");
    assert.equal((error.details as { adbServer: string }).adbServer, "cannot start server");
  });

  test("list and inspect read the AVD home the guarded commands use", async () => {
    const saved = { home: process.env.ANDROID_AVD_HOME, user: process.env.ANDROID_USER_HOME };
    const user = mkdtempSync(join(root, "user-"));
    try {
      delete process.env.ANDROID_AVD_HOME;
      process.env.ANDROID_USER_HOME = user;
      mkdirSync(join(user, "avd", "Pixel.avd"), { recursive: true });
      writeFileSync(join(user, "avd", "Pixel.ini"), `path=${join(user, "avd", "Pixel.avd")}\n`);
      writeFileSync(join(user, "avd", "Pixel.avd", "config.ini"), "hw.device.name=pixel_7\n");
      assert.deepEqual(discoverAvds(leaseAvdHome()).map((avd) => avd.name), ["Pixel"]);
      assert.equal((await pkg.inspectConfiguredAvd("Pixel")).exists, true);
    } finally {
      if (saved.home === undefined) delete process.env.ANDROID_AVD_HOME; else process.env.ANDROID_AVD_HOME = saved.home;
      if (saved.user === undefined) delete process.env.ANDROID_USER_HOME; else process.env.ANDROID_USER_HOME = saved.user;
    }
  });

  test("delete removes an AVD whose directory is gone, as inspect reports it", async () => {
    const previous = process.env.ANDROID_AVD_HOME;
    process.env.ANDROID_AVD_HOME = avds;
    try {
      const ini = join(avds, "Broken.ini");
      writeFileSync(ini, `path=${join(avds, "Broken.avd")}\n`);
      host.existingPaths.add(ini);
      assert.equal((await pkg.inspectConfiguredAvd("Broken")).exists, true);
      await pkg.deleteAvd(config, "Broken");
      assert.deepEqual(host.sdkCommands.at(-1), ["delete", "avd", "--name", "Broken"]);
      await rejects(pkg.deleteAvd(config, "Missing"), "EMULATOR_NOT_FOUND");
      assert.equal(host.sdkCommands.length, 1);
    } finally {
      if (previous === undefined) delete process.env.ANDROID_AVD_HOME; else process.env.ANDROID_AVD_HOME = previous;
    }
  });

  test("a relative owner worktree is recorded as an absolute path", async () => {
    addAvd("Pixel");
    await pkg.acquireLease(config, { purpose: "test", avd: "Pixel", owner: { worktree: "../wt" } });
    const holder = (await pkg.leaseStatus(config)).avds[0].holder as { owner: { worktree: string } };
    assert.equal(holder.owner.worktree, resolve("../wt"));
    addAvd("Other");
    await rejects(pkg.acquireLease(config, { purpose: "test", avd: "Other", owner: { worktree: "../wt", host: "another-mac" } }), "INVALID_ARGUMENT");
  });

  test("an ADB adapter sees only the server start", async () => {
    config = getDefaultRuntimeConfig({ runner, adbEndpoint: "tcp:5037", adb: async (args) => { adapterCalls.push(args); return ok(); } });
    addAvd("Pixel");
    const started = await pkg.startEmulator(config, { name: "Pixel" });
    await pkg.stopEmulator(config, { serial: started.serial });
    assert.ok(adapterCalls.length > 0);
    assert.deepEqual(adapterCalls.filter((args) => args.join(" ") !== "start-server"), []);
    assert.deepEqual(bypasses(), []);
  });

  test("a missing or failing helper refuses every guarded operation before any work", async () => {
    addAvd("Pixel");
    useSupportedBackend(engine, { ok: false, reason: "helper-missing", message: "The lease helper is missing" });
    const refusals = [
      pkg.startEmulator(config, { name: "Pixel" }),
      pkg.stopEmulator(config, { serial: "emulator-5554" }),
      pkg.pinTarget(config, { serial: "emulator-5554" }),
      pkg.createAvd(config, { name: "Fresh", systemImage: image, deviceProfile: "pixel_7", dataPartitionSize: "12G" }),
      pkg.deleteAvd(config, "Pixel"),
      pkg.setAvdDataPartitionSize(config, "Pixel", "24G"),
      pkg.leaseStatus(config),
      pkg.acquireLease(config, { purpose: "test" }),
    ];
    for (const refusal of refusals) await rejects(refusal, "LEASE_HELPER_UNAVAILABLE");
    assert.deepEqual(runner.calls, []);
    assert.equal(host.launches.length, 0);
    assert.deepEqual(pkg.leaseSupport(), { supported: false, reason: "helper-missing", root: "/fake-lease-root", helper: "/fake/lease-helper" });
  });

  test("an injected runner that does not declare its endpoint is refused", async () => {
    addAvd("Pixel");
    config = getDefaultRuntimeConfig({ runner });
    await rejects(pkg.startEmulator(config, { name: "Pixel" }), "INVALID_ARGUMENT");
    await rejects(pkg.leaseStatus(config), "INVALID_ARGUMENT");
    assert.deepEqual(runner.calls, []);
  });

  test("a remote or socket endpoint is refused", async () => {
    addAvd("Pixel");
    await rejects(pkg.startEmulator(getDefaultRuntimeConfig({ runner, adbEndpoint: "tcp:10.0.0.2:5037" }), { name: "Pixel" }), "LEASE_REMOTE_ENDPOINT");
    await rejects(pkg.startEmulator(getDefaultRuntimeConfig({ runner, adbEndpoint: "localfilesystem:/tmp/adb" }), { name: "Pixel" }), "LEASE_REMOTE_ENDPOINT");
    assert.equal(host.launches.length, 0);
  });

  test("maintenance refuses guarded operations at the public entry points, and require-empty checks records", async () => {
    addAvd("Pixel");
    addAvd("Other");
    const lease = await pkg.acquireLease(config, { purpose: "test", avd: "Pixel" });
    await rejects(pkg.setLeaseMaintenance(config, true, { requireEmpty: true }), "LEASE_NOT_EMPTY");
    assert.deepEqual(await pkg.leaseMaintenanceStatus(config), { maintenance: false });
    await pkg.setLeaseMaintenance(config, true);
    await rejects(pkg.startEmulator(config, { name: "Other" }), "LEASE_MAINTENANCE");
    await rejects(pkg.setAvdDataPartitionSize(config, "Other", "24G"), "LEASE_MAINTENANCE");
    await rejects(pkg.acquireLease(config, { purpose: "test", avd: "Other" }), "LEASE_MAINTENANCE");
    // Holders keep working.
    await pkg.checkLease(config, { lease: lease.lease });
    await pkg.renewLease(config, { lease: lease.lease, ttlSeconds: 600 });
    await pkg.releaseLease(config, { lease: lease.lease, stop: true });
    assert.deepEqual(await pkg.setLeaseMaintenance(config, false), { maintenance: false });
  });

  test("acquire fills in the owner", async () => {
    addAvd("Pixel");
    const previous = process.env.ANDROPERATOR_LEASE_OWNER;
    process.env.ANDROPERATOR_LEASE_OWNER = "agent-7";
    try {
      await pkg.acquireLease(config, { purpose: "test", avd: "Pixel" });
    } finally {
      if (previous === undefined) delete process.env.ANDROPERATOR_LEASE_OWNER; else process.env.ANDROPERATOR_LEASE_OWNER = previous;
    }
    const holder = ((await pkg.leaseStatus(config)).avds[0].holder as { owner: { label: string; worktree: string; host: string } });
    assert.equal(holder.owner.label, "agent-7");
    assert.ok(holder.owner.worktree.length > 0);
    assert.ok(holder.owner.host.length > 0);
  });

  test("a handle or target from the unleased path is refused", async () => {
    addAvd("Pixel");
    const forged = { unleased: true, avd: "Pixel", serial: "emulator-5554" } as unknown as pkg.EmulatorHandle;
    await rejects(pkg.pinTarget(config, { handle: forged }), "LEASE_TARGET_CHANGED");
    const target = { unleased: true, avd: "Pixel", serial: "emulator-5554", bootId: "b" } as unknown as pkg.PinnedTarget;
    await rejects(pkg.writeDeviceSetting(config, target, { namespace: "global", key: "k", value: "v" }), "LEASE_TARGET_CHANGED");
  });
});

describe("unleased (Linux and Intel Macs)", () => {
  let avdHome: string;
  const previousAvdHome = process.env.ANDROID_AVD_HOME;
  let running: { serial: string; avd: string; bootId: string } | null;
  let runner: ScriptedRunner;
  let config: RuntimeConfig;

  beforeEach(() => {
    useUnleasedBackend();
    avdHome = mkdtempSync(join(tmpdir(), "lease-api-unleased-"));
    process.env.ANDROID_AVD_HOME = avdHome;
    mkdirSync(join(avdHome, "Pixel.avd"));
    writeFileSync(join(avdHome, "Pixel.avd", "config.ini"), "hw.device.name=pixel_7\n");
    writeFileSync(join(avdHome, "Pixel.ini"), `path=${join(avdHome, "Pixel.avd")}\ntarget=android-35\n`);
    running = null;
    runner = new ScriptedRunner((_command, args) => {
      const line = args.join(" ");
      if (line === "devices") return ok(`List of devices attached\n${running ? `${running.serial}\tdevice\n` : ""}`);
      if (running && line === `-s ${running.serial} emu avd name`) return ok(`OK\n${running.avd}\n`);
      if (running && line.startsWith(`-s ${running.serial} shell getprop`)) return ok("1\n");
      if (running && line === `-s ${running.serial} shell cat /proc/sys/kernel/random/boot_id`) return ok(`${running.bootId}\n`);
      if (running && line.startsWith(`-s ${running.serial} shell settings put `)) return ok();
      if (running && line === `-s ${running.serial} emu kill`) return ok();
      return undefined;
    });
    // Spawning the emulator registers it.
    const spawn = runner.spawn.bind(runner);
    runner.spawn = (command, args, options) => { running = { serial: "emulator-5554", avd: args[0].slice(1), bootId: "boot-1" }; return spawn(command, args, options); };
    config = getDefaultRuntimeConfig({ runner });
  });
  afterEach(() => {
    blockPackagedBackend();
    rmSync(avdHome, { recursive: true, force: true });
    if (previousAvdHome === undefined) delete process.env.ANDROID_AVD_HOME; else process.env.ANDROID_AVD_HOME = previousAvdHome;
  });

  test("start launches with the managed options, waits for boot and issues a handle", async () => {
    const started = await pkg.startEmulator(config, { name: "Pixel", headless: true });
    assert.deepEqual([started.serial, started.booted, started.started], ["emulator-5554", true, true]);
    const spawned = runner.calls.find((call) => call.command === config.emulatorPath)!;
    assert.deepEqual(spawned.args, ["@Pixel", "-no-snapshot-load", "-no-boot-anim", "-crash-report-mode", "disabled", "-no-window", "-no-audio"]);
    const again = await pkg.startEmulator(config, { name: "Pixel" });
    assert.deepEqual([again.serial, again.started, again.handle], ["emulator-5554", false, null]);
    assert.equal(runner.calls.filter((call) => call.command === config.emulatorPath).length, 1);
  });

  test("both settings writes reach the pinned boot; a new boot refuses", async () => {
    const started = await pkg.startEmulator(config, { name: "Pixel" });
    const byHandle = await pkg.pinTarget(config, { handle: started.handle! });
    await pkg.writeDeviceSetting(config, byHandle, { namespace: "global", key: "stay_on_while_plugged_in", value: "7" });
    const bySerial = await pkg.pinTarget(config, { serial: "emulator-5554" });
    await pkg.writeDeviceSetting(config, bySerial, { namespace: "secure", key: "show_ime_with_hard_keyboard", value: "1" });
    const writes = runner.calls.filter((call) => call.args.some((arg) => arg.startsWith("settings put"))).map((call) => call.args.at(-1));
    assert.deepEqual(writes, ["settings put global stay_on_while_plugged_in '7'", "settings put secure show_ime_with_hard_keyboard '1'"]);
    running!.bootId = "boot-2";
    await rejects(pkg.writeDeviceSetting(config, bySerial, { namespace: "global", key: "k", value: "v" }), "LEASE_TARGET_CHANGED");
    running!.avd = "Other";
    await rejects(pkg.writeDeviceSetting(config, byHandle, { namespace: "global", key: "k", value: "v" }), "LEASE_TARGET_CHANGED");
  });

  test("stop resolves the AVD and refuses one this host does not define", async () => {
    running = { serial: "emulator-5554", avd: "Ghost", bootId: "b" };
    await rejects(pkg.stopEmulator(config, { serial: "emulator-5554" }), "EMULATOR_UNKNOWN_AVD");
    await rejects(pkg.stopEmulator(config, { serial: "emulator-5556" }), "EMULATOR_NOT_RUNNING");
    running.avd = "Pixel";
    assert.deepEqual(await pkg.stopEmulator(config, { serial: "emulator-5554" }), { avdName: "Pixel", serial: "emulator-5554", stopped: true });
    assert.equal(runner.calls.filter((call) => call.args.includes("kill")).length, 1);
  });

  test("lease input refuses LEASE_UNSUPPORTED_PLATFORM; options outside the allowlist refuse before any call", async () => {
    await rejects(pkg.acquireLease(config, { purpose: "test" }), "LEASE_UNSUPPORTED_PLATFORM");
    await rejects(pkg.leaseStatus(config), "LEASE_UNSUPPORTED_PLATFORM");
    await rejects(pkg.startEmulator(config, { name: "Pixel", lease: "0123abcd" }), "LEASE_UNSUPPORTED_PLATFORM");
    await rejects(pkg.pinTarget(config, { lease: "0123abcd" }), "LEASE_UNSUPPORTED_PLATFORM");
    await rejects(pkg.startEmulator(config, { name: "Pixel", options: ["-port", "5556"] }), "LEASE_OPTION_REFUSED");
    await rejects(pkg.startEmulator(config, { name: "Pixel", mode: "warm" as "cold" }), "INVALID_ARGUMENT");
    await rejects(pkg.writeDeviceSetting(config, {} as pkg.PinnedTarget, { namespace: "bogus" as "global", key: "k", value: "v" }), "INVALID_ARGUMENT");
    assert.equal(pkg.leaseSupport().reason, "platform");
    assert.equal(pkg.leaseSupport().supported, false);
  });
});

describe("helper probe", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "lease-probe-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const script = (body: string) => {
    const path = join(dir, "lease-helper");
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };

  test("missing, failing and wrong-protocol helpers are unavailable", () => {
    assert.equal((probeHelper(join(dir, "absent")) as { reason: string }).reason, "helper-missing");
    assert.equal((probeHelper(script("exit 1")) as { reason: string }).reason, "helper-probe-failed");
    assert.equal((probeHelper(script(`echo '{"ok":true,"protocol":1}'`)) as { reason: string }).reason, "helper-probe-failed");
    assert.equal((probeHelper(script("echo not-json")) as { reason: string }).reason, "helper-probe-failed");
    assert.deepEqual(probeHelper(script(`echo '{"ok":true,"protocol":2}'`)), { ok: true });
  });

  test("the built helper passes", { skip: process.platform === "darwin" && process.arch === "arm64" ? false : "the lease helper is macOS arm64 only" }, () => {
    assert.deepEqual(probeHelper(resolve("build/lease-helper")), { ok: true });
  });
});
