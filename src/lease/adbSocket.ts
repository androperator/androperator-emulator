// A minimal ADB smart-socket and emulator-console client. It talks to an already
// running ADB server and never starts one, so it is safe inside a held command
// (docs/lease-protocol.md, "Held device commands").
import { connect, type Socket } from "node:net";
import { readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

export interface ShellResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** A command reached its total time limit; what it had already sent may still take effect. */
export class SocketTimeout extends Error {}

class Reader {
  private buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;

  constructor(socket: Socket) {
    socket.on("data", (chunk: Buffer) => { this.buffer = Buffer.concat([this.buffer, chunk]); this.wake(); });
    socket.on("end", () => { this.ended = true; this.wake(); });
    socket.on("close", () => { this.ended = true; this.wake(); });
    socket.on("error", (error) => { this.failure = error; this.wake(); });
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  private async more(): Promise<boolean> {
    if (this.failure) throw this.failure;
    if (this.ended) return false;
    await new Promise<void>((resolve) => { this.waiter = resolve; });
    if (this.failure) throw this.failure;
    return true;
  }

  async exactly(length: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      if (!(await this.more()) && this.buffer.length < length) throw new Error("connection closed early");
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  async rest(): Promise<Buffer> {
    while (await this.more()) { /* read to EOF */ }
    const out = this.buffer;
    this.buffer = Buffer.alloc(0);
    return out;
  }

  /** Reads lines until one satisfies `done`; returns all lines read. */
  async lines(done: (line: string) => boolean): Promise<string[]> {
    const lines: string[] = [];
    for (;;) {
      let index: number;
      while ((index = this.buffer.indexOf(10)) >= 0) {
        const line = this.buffer.subarray(0, index).toString("utf8").replace(/\r$/, "");
        this.buffer = this.buffer.subarray(index + 1);
        lines.push(line);
        if (done(line)) return lines;
      }
      if (!(await this.more())) throw new Error(`connection closed after: ${lines.join(" | ")}`);
    }
  }
}

/**
 * Connects with one deadline for the whole command: connecting, sending and reading the
 * full reply. At the deadline the socket is destroyed, which fails any pending read.
 */
function open(port: number, timeoutMs: number): Promise<{ socket: Socket; reader: Reader }> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host: "127.0.0.1", port });
    const timer = setTimeout(() => {
      const error = new SocketTimeout(`timed out after ${timeoutMs} ms`);
      socket.destroy(error);
      reject(error);
    }, timeoutMs);
    socket.once("close", () => clearTimeout(timer));
    socket.once("error", (error) => reject(error));
    socket.once("connect", () => {
      socket.removeAllListeners("error");
      socket.on("error", () => undefined);
      resolve({ socket, reader: new Reader(socket) });
    });
  });
}

async function request(socket: Socket, reader: Reader, payload: string): Promise<void> {
  const body = Buffer.from(payload, "utf8");
  socket.write(Buffer.concat([Buffer.from(body.length.toString(16).padStart(4, "0"), "ascii"), body]));
  const status = (await reader.exactly(4)).toString("ascii");
  if (status === "OKAY") return;
  if (status === "FAIL") {
    const length = parseInt((await reader.exactly(4)).toString("ascii"), 16);
    throw new Error((await reader.exactly(length)).toString("utf8"));
  }
  throw new Error(`unexpected ADB reply ${JSON.stringify(status)}`);
}

export interface AdbDevice {
  serial: string;
  state: string;
}

export async function adbDevices(serverPort: number, timeoutMs = 10_000): Promise<AdbDevice[]> {
  const { socket, reader } = await open(serverPort, timeoutMs);
  try {
    await request(socket, reader, "host:devices");
    const length = parseInt((await reader.exactly(4)).toString("ascii"), 16);
    const text = (await reader.exactly(length)).toString("utf8");
    // `<serial>\t<state>`: a device found over Wi-Fi may have spaces in its serial.
    return text.split("\n").filter((line) => line.trim()).map((line) => {
      const [serial, state] = line.split("\t");
      return { serial, state: state?.trim() || "unknown" };
    });
  } finally {
    socket.destroy();
  }
}

/** Runs a shell command over the shell protocol, which carries the exit status. */
export async function adbShell(serverPort: number, serial: string, command: string, timeoutMs = 15_000): Promise<ShellResult> {
  const { socket, reader } = await open(serverPort, timeoutMs);
  try {
    await request(socket, reader, `host:transport:${serial}`);
    await request(socket, reader, `shell,v2,raw:${command}`);
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    for (;;) {
      const header = await reader.exactly(5);
      const id = header[0];
      const data = await reader.exactly(header.readUInt32LE(1));
      if (id === 1) stdout.push(data);
      else if (id === 2) stderr.push(data);
      else if (id === 3) {
        return { stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), exitCode: data[0] ?? 255 };
      }
    }
  } finally {
    socket.destroy();
  }
}

function consoleToken(): string {
  return readFileSync(join(userInfo().homedir, ".emulator_console_auth_token"), "utf8").trim();
}

/** `OK`, `KO`, or either with `: message`; an AVD name may start with the same letters. */
const consoleDone = (line: string) => /^(OK|KO)(:.*)?$/.test(line.trim());

async function consoleSession<T>(consolePort: number, timeoutMs: number, readToken: () => string, body: (send: (command: string) => Promise<string[]>, reader: Reader) => Promise<T>): Promise<T> {
  const { socket, reader } = await open(consolePort, timeoutMs);
  try {
    await reader.lines(consoleDone);
    const send = async (command: string): Promise<string[]> => {
      socket.write(`${command}\r\n`);
      const lines = await reader.lines(consoleDone);
      const last = lines[lines.length - 1];
      if (last.startsWith("KO")) throw new Error(`console ${command.split(" ")[0]}: ${last}`);
      return lines.slice(0, -1);
    };
    // Read after the banner: the emulator creates the file when it starts.
    const token = readToken();
    if (token) await send(`auth ${token}`);
    return await body(send, reader);
  } finally {
    socket.destroy();
  }
}

export async function consoleAvdName(consolePort: number, timeoutMs = 5_000, readToken = consoleToken): Promise<string> {
  return consoleSession(consolePort, timeoutMs, readToken, async (send) => {
    const name = (await send("avd name")).map((line) => line.trim()).find(Boolean);
    if (!name) throw new Error("the emulator console returned no AVD name");
    return name;
  });
}

export async function consoleKill(consolePort: number, timeoutMs: number): Promise<void> {
  await consoleSession(consolePort, timeoutMs, consoleToken, async (send) => { await send("kill"); });
}
