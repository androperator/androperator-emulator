#!/usr/bin/env node
// The held device client (docs/lease-protocol.md, "Held device commands"). It runs
// under `lease-helper hold`, so the fleet lock stays held until it exits. It talks to
// the already running ADB server and emulator console directly and never starts an
// ADB server. Prints one JSON line: {ok, stdout, exitCode}, or {ok: false, timedOut: true} at its time limit.
//
//   heldDeviceClient.js kill <consolePort>
//   heldDeviceClient.js shell <adbServerPort> <serial> <command>
import { adbShell, consoleKill } from "./adbSocket.js";

async function main(argv: string[]): Promise<{ ok: boolean; stdout: string; exitCode: number }> {
  const [operation, ...rest] = argv;
  if (operation === "kill" && rest.length === 1 && /^\d+$/.test(rest[0])) {
    await consoleKill(Number(rest[0]));
    return { ok: true, stdout: "", exitCode: 0 };
  }
  if (operation === "shell" && rest.length === 3 && /^\d+$/.test(rest[0])) {
    const result = await adbShell(Number(rest[0]), rest[1], rest[2]);
    return { ok: result.exitCode === 0, stdout: result.stdout, exitCode: result.exitCode };
  }
  throw new Error("usage: kill <consolePort> | shell <adbServerPort> <serial> <command>");
}

// The client's own limits: connecting, authenticating and reading the reply together.
const LIMIT_MS = process.argv[2] === "kill" ? 10_000 : 30_000;
const limit = setTimeout(() => {
  process.stdout.write(`${JSON.stringify({ ok: false, stdout: "", exitCode: -1, timedOut: true })}\n`, () => process.exit(1));
}, LIMIT_MS);

main(process.argv.slice(2)).finally(() => clearTimeout(limit)).then(
  (result) => { process.stdout.write(`${JSON.stringify(result)}\n`); process.exitCode = result.ok ? 0 : 1; },
  (error: Error) => { process.stdout.write(`${JSON.stringify({ ok: false, stdout: "", exitCode: -1, error: error.message })}\n`); process.exitCode = 1; },
);
