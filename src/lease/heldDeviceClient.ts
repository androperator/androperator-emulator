#!/usr/bin/env node
// The held device client (docs/lease-protocol.md, "Held device commands"). It runs
// under `lease-helper hold`, so the fleet lock stays held until it exits. It talks to
// the already running ADB server and emulator console directly and never starts an
// ADB server. Prints one JSON line: {ok, stdout, exitCode}, or {ok: false, timedOut: true} at its time limit.
//
//   heldDeviceClient.js kill <consolePort>
//   heldDeviceClient.js shell <adbServerPort> <serial> <command>
import { adbShell, consoleKill, SocketTimeout } from "./adbSocket.js";

// The client's own limits: connecting, authenticating and reading the reply together. The
// socket client enforces them, so there is one timer per command.
const KILL_LIMIT_MS = 10_000;
const SHELL_LIMIT_MS = 30_000;

interface Reply { ok: boolean; stdout: string; exitCode: number; timedOut?: true; error?: string }

async function main(argv: string[]): Promise<Reply> {
  const [operation, ...rest] = argv;
  if (operation === "kill" && rest.length === 1 && /^\d+$/.test(rest[0])) {
    await consoleKill(Number(rest[0]), KILL_LIMIT_MS);
    return { ok: true, stdout: "", exitCode: 0 };
  }
  if (operation === "shell" && rest.length === 3 && /^\d+$/.test(rest[0])) {
    const result = await adbShell(Number(rest[0]), rest[1], rest[2], SHELL_LIMIT_MS);
    return { ok: result.exitCode === 0, stdout: result.stdout, exitCode: result.exitCode };
  }
  throw new Error("usage: kill <consolePort> | shell <adbServerPort> <serial> <command>");
}

const reply = await main(process.argv.slice(2)).catch((error: Error): Reply => ({
  ok: false, stdout: "", exitCode: -1, ...(error instanceof SocketTimeout ? { timedOut: true } : { error: error.message }),
}));
process.stdout.write(`${JSON.stringify(reply)}\n`);
process.exitCode = reply.ok ? 0 : 1;
