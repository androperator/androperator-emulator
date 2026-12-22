import { fail } from "./errors.js";

/** A normalized local ADB server endpoint, `tcp:127.0.0.1:<port>`. */
export interface Endpoint {
  key: string;
  port: number;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function parsePort(text: string, source: string): number {
  if (!/^\d{1,5}$/.test(text) || Number(text) < 1 || Number(text) > 65535) {
    fail("LEASE_REMOTE_ENDPOINT", `${source} names an invalid ADB server port: ${text}`, { source });
  }
  return Number(text);
}

function local(host: string, port: number, source: string): Endpoint {
  if (!LOOPBACK.has(host.toLowerCase())) {
    fail("LEASE_REMOTE_ENDPOINT", `Leases need a local ADB server; ${source} names ${host}`, { source, host });
  }
  return { key: `tcp:127.0.0.1:${port}`, port };
}

/**
 * Resolves the ADB server the way adb does (ADB_SERVER_SOCKET, else
 * ANDROID_ADB_SERVER_ADDRESS and ANDROID_ADB_SERVER_PORT, else tcp:localhost:5037) and
 * refuses anything an emulator could not register with.
 */
export function resolveEndpoint(env: NodeJS.ProcessEnv = process.env): Endpoint {
  const socket = env.ADB_SERVER_SOCKET;
  if (socket) {
    if (socket.startsWith("localfilesystem:") || socket.startsWith("localabstract:") || socket.startsWith("localreserved:")) {
      fail("LEASE_REMOTE_ENDPOINT", "Leases need a TCP ADB server: an emulator cannot register with a local socket server", { source: "ADB_SERVER_SOCKET" });
    }
    const match = /^tcp:(?:(\[[^\]]+\]|[^:]+):)?(\d+)$/.exec(socket);
    if (match === null) fail("LEASE_REMOTE_ENDPOINT", `Unsupported ADB_SERVER_SOCKET: ${socket}`, { source: "ADB_SERVER_SOCKET" });
    return local(match[1] ?? "localhost", parsePort(match[2], "ADB_SERVER_SOCKET"), "ADB_SERVER_SOCKET");
  }
  const address = env.ANDROID_ADB_SERVER_ADDRESS;
  const port = env.ANDROID_ADB_SERVER_PORT;
  return local(address || "localhost", port ? parsePort(port, "ANDROID_ADB_SERVER_PORT") : 5037,
    address ? "ANDROID_ADB_SERVER_ADDRESS" : "ANDROID_ADB_SERVER_PORT");
}
