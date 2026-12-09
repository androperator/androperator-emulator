// The real host's held commands, run through the built lease-helper with a temporary
// lease root and harmless programs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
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
