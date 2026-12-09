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

test("a held program that exits 4 itself is not mistaken for the helper's time limit", async () => {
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
