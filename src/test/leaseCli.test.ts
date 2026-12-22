// The `lease` and guarded ordinary CLI commands: argument validation (usage errors exit 2
// and touch nothing), refusals that are operation failures (exit 1) and `--version`.
// Commands that reach the engine are covered through the library API on a simulated host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const supportedMac = process.platform === "darwin" && process.arch === "arm64";
// A local `release:pack --with-helper` leaves a staged helper beside the build.
const staged = supportedMac && existsSync(resolve("helper/darwin-arm64/lease-helper")) ? "a lease helper is staged beside the build" : false;

const cli = resolve("dist/cli.js");
const run = (args: string[]) => {
  const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", env: { ...process.env, ANDROID_HOME: "/nonexistent-sdk", ADB_PATH: "/nonexistent-sdk/adb" } });
  return { status: result.status, stderr: result.stderr, envelope: JSON.parse(result.stdout) as { ok: boolean; data?: Record<string, unknown>; hint?: string; error?: { code: string; message: string; hint?: string; details?: Record<string, unknown> } } };
};

test("the packaged backend works inside a consumer's node --test run", () => {
  // Node sets NODE_TEST_CONTEXT in every test file's process, and children inherit it.
  const script = `
    const { leaseBackend } = await import(${JSON.stringify(new URL("../lease/backend.js", import.meta.url).href)});
    try { leaseBackend().engine("/sdk/emulator", { port: 5037, key: "tcp:127.0.0.1:5037" }); console.log("constructed"); }
    catch (error) { console.log(error.code ?? "UNCODED: " + error.message); }`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", env: { ...process.env, NODE_TEST_CONTEXT: "child-v8" } });
  assert.match(result.stdout.trim(), /^(constructed|LEASE_HELPER_UNAVAILABLE|LEASE_UNSUPPORTED_PLATFORM)$/, result.stderr);
});

test("malformed lease and guarded commands are usage errors", () => {
  for (const args of [
    ["lease"], ["lease", "bogus"], ["lease", "status", "extra"], ["lease", "status", "--stop"],
    ["lease", "check"], ["lease", "check", "--lease", "XYZ"], ["lease", "check", "--lease", "0123abcd", "--serial", " "],
    ["lease", "check", "--lease", "0123abcd", "--avd", ""],
    ["lease", "acquire"], ["lease", "acquire", "--purpose", " "],
    ["lease", "acquire", "--purpose", "p", "--avd", "A", "--api", "35"],
    ["lease", "acquire", "--purpose", "p", "--take-running"], ["lease", "acquire", "--purpose", "p", "--reclaim"],
    ["lease", "acquire", "--purpose", "p", "--avd", "A", "--avd", "B"],
    ["lease", "acquire", "--phone", "R5"], ["lease", "acquire", "--purpose", "p", "--phone", " "],
    ["lease", "acquire", "--purpose", "p", "--phone", "R5", "--avd", "A"], ["lease", "acquire", "--purpose", "p", "--phone", "R5", "--take-running"],
    ["lease", "acquire", "--purpose", "p", "--phone", "R5", "--boot-timeout", "5m"], ["lease", "status", "--phone", "R5"],
    ["lease", "hold"], ["lease", "hold", "--phone", "R5", "--note", ""], ["lease", "hold", "--phone", "R5", "--purpose", "p"],
    ["dhu-start", "R5", "--lease", "nope"], ["lease", "unhold"], ["lease", "unhold", "--phone", "R5", "--note", "n"],
    ["lease", "acquire", "--purpose", "p", "--port", "5555"], ["lease", "acquire", "--purpose", "p", "--port", "5586"],
    ["lease", "acquire", "--purpose", "p", "--api", "0"], ["lease", "acquire", "--purpose", "p", "--form", "watch"],
    ["lease", "acquire", "--purpose", "p", "--ttl", "5x"], ["lease", "acquire", "--purpose", "p", "--ttl", "99999999999h"],
    ["lease", "acquire", "--purpose", "p", "--wait", "-1"],
    ["lease", "renew", "--lease", "0123abcd", "--stop"], ["lease", "release"], ["lease", "recover"],
    ["lease", "recover", "--avd", "A", "--avd", "B"],
    ["lease", "maintenance"], ["lease", "maintenance", "maybe"], ["lease", "maintenance", "off", "--require-empty"],
    ["stop", "My_AVD"], ["stop", "emulator-5554", "--serial", "emulator-5556"], ["stop", "--serial", "emulator-5554", "--device", "emulator-5556"], ["stop"],
    ["lease", "release", "0123abcd", "--lease", "4567cdef"], ["lease", "renew", "0123abcd", "4567cdef"], ["lease", "check", "My_AVD"],
    ["lease", "acquire", "My_AVD", "--purpose", "p"], ["lease", "acquire", "--purpose", "p", "--device", "emulator-5554"],
    ["lease", "acquire", "--purpose", "p", "--ttl", "3600"], ["lease", "acquire", "--purpose", "p", "--wait", "600"], ["lease", "acquire", "--purpose", "p", "--boot-timeout", "00"], ["stop", "--serial", "pixel"], ["stop", "--serial", "emulator-5554", "--lease", "nothex00"],
    ["start", "Pixel", "--mode", "warm"], ["start", "Pixel", "--serial", "emulator-5554"], ["start", "Pixel", "--lease", "short"],
    ["--json", "lease", "status", "--bogus"],
  ]) {
    const result = run(args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${JSON.stringify(result.envelope)}`);
    assert.equal(result.envelope.error?.code, "USAGE", args.join(" "));
    assert.match(result.envelope.error?.hint ?? "", /^(Use: `|Run `androperator-emulator --help`)/, args.join(" "));
    assert.equal(result.stderr, "");
  }
});

test("--mode with --lease is an operation refusal, the same on every platform", () => {
  const result = run(["start", "Pixel", "--mode", "cold", "--lease", "0123abcd"]);
  assert.equal(result.status, 1);
  assert.equal(result.envelope.error?.code, "LEASE_OPTION_REFUSED");
});

test("lease commands without working leases fail as operations, never as an empty fleet", { skip: staged }, () => {
  for (const args of [["lease", "status"], ["--json", "lease", "status"], ["lease", "--output", "json", "status"]]) {
    const result = run(args);
    // The test build stages no helper, so a supported Mac reports it unavailable.
    assert.equal(result.status, 1, JSON.stringify(result.envelope));
    assert.equal(result.envelope.error?.code, supportedMac ? "LEASE_HELPER_UNAVAILABLE" : "LEASE_UNSUPPORTED_PLATFORM");
  }
});

test("--version reports the lease root, and the lease capability only where leases work", { skip: staged }, () => {
  const { envelope } = run(["--version"]);
  const data = envelope.data as { capabilities: string[]; leaseRoot?: string; leaseSchema?: number };
  assert.ok(data.leaseRoot && data.leaseRoot.endsWith("/.androperator/emulators"));
  // No helper is staged beside the test build.
  assert.equal(data.capabilities.includes("lease"), false);
  assert.equal(data.leaseSchema, undefined);
});

test("a usage hint shows the shape of the command that was meant, also when options do not parse", () => {
  const hint = (...args: string[]) => run(args).envelope.error!.hint!;
  assert.match(hint("start", "Pixel", "--no-such-flag"), /^Use: `androperator-emulator start <name>/);
  assert.match(hint("--json", "lease", "renew"), /^Use: `androperator-emulator lease renew --lease ID .*lease status/s);
  assert.match(hint("lease", "extend"), /^Run `androperator-emulator --help`/);
  assert.match(hint("nonsense"), /^Run `androperator-emulator --help`/);
  assert.match(hint("stop", "My_AVD"), /androperator-emulator status/);
});

test("common first guesses reach the same command as the documented form", () => {
  // Without a helper, an SDK or ADB each of these gets past its arguments and then fails.
  for (const [guess, documented] of [
    [["lease", "list"], ["lease", "status"]],
    [["lease", "release", "0123abcd"], ["lease", "release", "--lease", "0123abcd"]],
    [["lease", "renew", "0123abcd", "--ttl", "30m"], ["lease", "renew", "--lease", "0123abcd", "--ttl", "30m"]],
    [["lease", "restart", "0123abcd"], ["lease", "restart", "--lease", "0123abcd"]],
    [["lease", "check", "0123abcd", "--device", "emulator-9998"], ["lease", "check", "--lease", "0123abcd", "--serial", "emulator-9998"]],
    [["stop", "emulator-9998"], ["stop", "--serial", "emulator-9998"]],
    [["stop", "--device", "emulator-9998"], ["stop", "--serial", "emulator-9998"]],
  ]) {
    const [a, b] = [run(guess), run(documented)];
    assert.equal(a.status, 1, `${guess.join(" ")}: ${JSON.stringify(a.envelope)}`);
    assert.deepEqual(a.envelope, b.envelope, guess.join(" "));
  }
});

test("an operation failure carries its hint beside the message, and success data stays unchanged", { skip: staged }, () => {
  const failed = run(["lease", "status"]).envelope;
  assert.ok(failed.error!.hint);
  assert.deepEqual(Object.keys(failed.error!).slice(0, 3), ["code", "message", "hint"]);
  const help = run(["--help"]);
  assert.deepEqual([help.status, "hint" in help.envelope, "hint" in help.envelope.data!], [0, false, false]);
});
