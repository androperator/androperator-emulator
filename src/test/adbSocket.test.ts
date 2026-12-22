// The package's ADB and console socket client bounds each command's total time,
// not just idle time, so a peer that trickles bytes cannot keep a lock section open.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type Socket } from "node:net";
import { adbDevices, adbShell, consoleAvdName } from "../lease/adbSocket.js";
import { runHostCommand } from "../lease/nodeHost.js";

/** A server that sends a valid start of a reply, then one byte at a time, forever. */
async function trickler(prefix: string): Promise<{ server: Server; port: number; sockets: Set<Socket> }> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => undefined);
    socket.write(prefix);
    // Never completes a reply, but is never idle for long.
    const timer = setInterval(() => socket.write("x"), 50);
    socket.on("close", () => { clearInterval(timer); sockets.delete(socket); });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { server, port: (server.address() as { port: number }).port, sockets };
}

test("every socket command fails at its total time limit even while the peer keeps sending", async () => {
  for (const [prefix, run] of [
    // OKAY, then a 64 KiB device list that never arrives.
    ["OKAYffff", (port: number) => adbDevices(port, 300)],
    // Transport and shell accepted, then a shell packet that never completes.
    ["OKAYOKAY", (port: number) => adbShell(port, "emulator-5554", "true", 300)],
    // A console banner line that never ends.
    ["", (port: number) => consoleAvdName(port, 300, () => "")],
  ] as const) {
    const { server, port, sockets } = await trickler(prefix);
    try {
      const started = Date.now();
      await assert.rejects(run(port), /timed out/);
      assert.ok(Date.now() - started < 2_000, `took ${Date.now() - started} ms`);
    } finally {
      for (const socket of sockets) socket.destroy();
      server.close();
    }
  }
});

test("host tools are killed at their time limit", async () => {
  const started = Date.now();
  await assert.rejects(runHostCommand("/bin/sleep", ["30"], { timeoutMs: 200 }));
  assert.ok(Date.now() - started < 2_000);
});

test("an AVD whose name starts like a console status line is read whole", async () => {
  for (const name of ["OKTest", "KOala"]) {
    const server = createServer((socket) => {
      socket.on("error", () => undefined);
      socket.write("Android Console: type 'help'\r\nOK\r\n");
      socket.on("data", (data) => {
        for (const line of data.toString("utf8").split("\r\n").filter(Boolean)) {
          socket.write(line === "avd name" ? `${name}\r\nOK\r\n` : "OK\r\n");
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      assert.equal(await consoleAvdName((server.address() as { port: number }).port, 2_000, () => "token"), name);
    } finally {
      server.close();
    }
  }
});

test("a device found over Wi-Fi keeps the spaces in its serial", async () => {
  const list = "R5CTEST0001\tdevice\nadb-R5CTEST0001-ab (2)._adb-tls-connect._tcp\toffline\n";
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.on("data", () => socket.end(`OKAY${list.length.toString(16).padStart(4, "0")}${list}`));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.deepEqual(await adbDevices((server.address() as { port: number }).port, 2_000), [
      { serial: "R5CTEST0001", state: "device" }, { serial: "adb-R5CTEST0001-ab (2)._adb-tls-connect._tcp", state: "offline" }]);
  } finally {
    server.close();
  }
});
