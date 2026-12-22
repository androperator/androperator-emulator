// The real host's held commands, run through the built lease-helper with a temporary
// lease root and harmless programs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { NodeHost } from "../lease/nodeHost.js";
import { LeaseStore } from "../lease/store.js";
import type { Endpoint } from "../lease/endpoint.js";

const helper = resolve("build", "lease-helper");
// The real host needs the native helper, which exists only on macOS arm64.
const skip = process.platform === "darwin" && process.arch === "arm64" ? false : "the lease helper is macOS arm64 only";

test("a held program that exits 4 itself is not mistaken for the helper's time limit", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  try {
    const store = new LeaseStore(root);
    const host = new NodeHost({ helper, store, endpoint: { key: "127.0.0.1:5037", port: 5037 } as unknown as Endpoint, emulatorPath: "/nonexistent", avds: async () => [] });
    const result = await host.withLock((section) => section.heldSdk("/bin/sh", ["-c", "exit 4"], () => undefined));
    assert.equal(result.timedOut, false);
    assert.equal(result.exitCode, 4);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a held command returns at the helper's exit report, not when an escaped descendant closes stdout", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  try {
    const store = new LeaseStore(root);
    const host = new NodeHost({ helper, store, endpoint: { key: "127.0.0.1:5037", port: 5037 } as unknown as Endpoint, emulatorPath: "/nonexistent", avds: async () => [] });
    // The descendant leaves the group and closes the inherited lock but keeps stdout open.
    const script = `perl -e 'use POSIX; setpgid(0,0); POSIX::close(3); sleep 6' & sleep 1; echo '{"ok":true,"stdout":"done","exitCode":0}'`;
    const started = Date.now();
    const result = await host.withLock((section) => section.heldSdk("/bin/sh", ["-c", script], () => undefined));
    assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
    assert.equal(result.exitCode, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed SDK command's error output reaches the caller", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  try {
    const host = new NodeHost({ helper, store: new LeaseStore(root), endpoint: { key: "tcp:127.0.0.1:5037", port: 5037 }, emulatorPath: "/nonexistent", avds: async () => [] });
    const result = await host.withLock((section) => section.heldSdk("/bin/sh", ["-c", "echo progress; echo 'Error: no such device' >&2; exit 1"], () => undefined));
    assert.deepEqual([result.exitCode, result.stdout.trim(), result.stderr?.trim()], [1, "progress", "Error: no such device"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a helper that cannot be started fails as unavailable instead of crashing the process", async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  try {
    const broken = join(root, "lease-helper");
    writeFileSync(broken, "not executable", { mode: 0o600 });
    const make = (path: string) => new NodeHost({ helper: path, store: new LeaseStore(join(root, "root")), endpoint: { key: "tcp:127.0.0.1:5037", port: 5037 }, emulatorPath: "/nonexistent", avds: async () => [] });
    const unavailable = (error: { code?: string }) => error.code === "LEASE_HELPER_UNAVAILABLE";
    await assert.rejects(make(broken).withLock(async () => undefined), unavailable);
    if (skip) return;
    // The helper stops being startable after the lock was taken.
    const options = { helper, store: new LeaseStore(join(root, "root")), endpoint: { key: "tcp:127.0.0.1:5037", port: 5037 }, emulatorPath: "/nonexistent", avds: async () => [] };
    const host = new NodeHost(options);
    await host.withLock(async (section) => {
      options.helper = broken;
      await assert.rejects(section.heldSdk("/usr/bin/true", [], () => undefined), unavailable);
      await assert.rejects(section.launch({ program: "/usr/bin/true", args: [], log: join(root, "log"), env: {} }, { identified: () => undefined, granted: () => undefined }), unavailable);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the real held client reports its own time limit when the emulator console hangs", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  const sockets = new Set<Socket>();
  const silent = createServer((socket) => { sockets.add(socket); socket.on("error", () => undefined); });
  await new Promise<void>((done) => silent.listen(0, "127.0.0.1", done));
  try {
    const port = (silent.address() as { port: number }).port;
    const host = new NodeHost({ helper, store: new LeaseStore(root), endpoint: { key: "tcp:127.0.0.1:5037", port: 5037 }, emulatorPath: "/nonexistent", avds: async () => [] });
    const started = Date.now();
    const result = await host.withLock((section) => section.heldConsoleKill(`emulator-${port}`));
    assert.equal(result.timedOut, true);
    assert.ok(Date.now() - started >= 9_900, `took ${Date.now() - started} ms`);
  } finally {
    for (const socket of sockets) socket.destroy();
    silent.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a shell command cut off after dispatch has no exit status; one the guest answers has its own", { skip }, async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  let reply: Buffer | null = null;
  const server = createServer((socket) => {
    let requests = 0;
    socket.on("error", () => undefined);
    socket.on("data", () => {
      requests++;
      socket.write("OKAY");
      if (requests !== 2) return;
      if (reply) socket.end(reply); else socket.end();
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as { port: number };
    const host = new NodeHost({ helper, store: new LeaseStore(root), endpoint: { key: `tcp:127.0.0.1:${port}`, port }, emulatorPath: "/nonexistent", avds: async () => [] });
    const shell = () => host.withLock((section) => section.heldShell("emulator-5554", "settings put global k 1"));
    const cut = await shell();
    assert.deepEqual([cut.ok, cut.exitCode, cut.timedOut], [false, -1, false]);
    reply = Buffer.from([3, 1, 0, 0, 0, 20]); // shell protocol: exit packet, one byte, status 20
    assert.equal((await shell()).exitCode, 20);
  } finally {
    server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("binary paths have their on-disk letter case, as the kernel reports them", { skip: process.platform !== "darwin" }, () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  try {
    const qemuDir = join(root, "Sdk", "emulator", "qemu", "darwin-aarch64");
    mkdirSync(qemuDir, { recursive: true });
    writeFileSync(join(root, "Sdk", "emulator", "emulator"), "#!/bin/sh\n", { mode: 0o755 });
    writeFileSync(join(qemuDir, "qemu-system-aarch64"), "");
    const host = new NodeHost({ helper, store: new LeaseStore(join(root, "root")), endpoint: { key: "tcp:127.0.0.1:5037", port: 5037 }, emulatorPath: join(root, "sdk", "Emulator", "emulator"), avds: async () => [] });
    const real = realpathSync.native(root);
    assert.deepEqual(host.binaries([]), { launcher: join(real, "Sdk", "emulator", "emulator"), qemu: join(real, "Sdk", "emulator", "qemu", "darwin-aarch64", "qemu-system-aarch64") });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the emulator is found through PATH, and a missing one is a missing SDK tool", async () => {
  const root = mkdtempSync(join(tmpdir(), "lease-host-"));
  const previous = process.env.PATH;
  try {
    writeFileSync(join(root, "emulator"), "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = root;
    const make = (emulatorPath: string) => new NodeHost({ helper, store: new LeaseStore(join(root, "root")), endpoint: { key: "tcp:127.0.0.1:5037", port: 5037 }, emulatorPath, avds: async () => [] });
    assert.equal(make("emulator").binaries([]).launcher, realpathSync.native(join(root, "emulator")));
    for (const missing of ["no-such-emulator", join(root, "missing", "emulator")]) {
      assert.throws(() => make(missing).binaries([]), (error: { code?: string }) => error.code === "ANDROID_SDK_TOOL_MISSING");
    }
  } finally {
    process.env.PATH = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
