// Real-process acceptance tests for native/lease-helper.c (macOS arm64 only).
//
// The pause-and-kill schedules use the test build (build/lease-helper-test), which waits
// at the point named by LEASE_HELPER_PAUSE until the test resumes or kills it.
// `npm run build:helper` builds both binaries.
import { after, describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LineReader, runLock, startHandoff, type Json } from "./fixtures/leaseHelperProcess.js";

const repo = resolve(import.meta.dirname, "..", "..");
const testHelper = join(repo, "build", "lease-helper-test");
const releaseHelper = join(repo, "build", "lease-helper");
const driver = join(import.meta.dirname, "fixtures", "leaseHelperDriver.js");
const supported = process.platform === "darwin" && process.arch === "arm64";

const workspace = mkdtempSync(join(tmpdir(), "lease-helper-"));
const lockPath = join(workspace, "fleet.lock");
writeFileSync(lockPath, "");
const pauses = join(workspace, "pauses");
mkdirSync(pauses);
const pauseEnv = (point: string): NodeJS.ProcessEnv => ({ ...process.env, LEASE_HELPER_PAUSE: point, LEASE_HELPER_PAUSE_DIR: pauses });
const spawned = new Set<number>();
after(() => {
  for (const pid of spawned) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Already gone.
    }
  }
  rmSync(workspace, { recursive: true, force: true });
});

const track = (pid: unknown): number => {
  assert.equal(typeof pid, "number");
  spawned.add(pid as number);
  return pid as number;
};
const openLock = () => openSync(lockPath, "r+");
const marker = (name: string) => join(workspace, `${name}-${process.hrtime.bigint()}`);
const stat = (pid: number) => spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  return !stat(pid).startsWith("Z");
};
const groupMembers = (pgid: number): number[] =>
  spawnSync("ps", ["-axo", "pid=,pgid=,stat="], { encoding: "utf8" })
    .stdout.split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter(([pid, group, state]) => pid && Number(group) === pgid && !state?.startsWith("Z"))
    .map(([pid]) => Number(pid));

async function waitFor(check: () => boolean | Promise<boolean>, what: string, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}
const waitStopped = (pid: number) => waitFor(() => stat(pid).startsWith("T"), `${pid} to stop`);
const waitPaused = (pid: number) => waitFor(() => existsSync(join(pauses, `${pid}.paused`)), `${pid} to reach its pause point`);
const resume = (pid: number) => writeFileSync(join(pauses, `${pid}.resume`), "");
const waitGone = (pid: number) => waitFor(() => !alive(pid), `${pid} to exit`);

/** True when a fresh open file description can take the lock right now (it is released again). */
async function lockFree(): Promise<boolean> {
  const fd = openLock();
  try {
    return (await runLock(releaseHelper, fd, 0).done).output?.ok === true;
  } finally {
    closeSync(fd);
  }
}

async function acquire(fd: number) {
  const result = await runLock(releaseHelper, fd, 1_000).done;
  assert.deepEqual(result.output, { ok: true });
}

/** A test parent process, killed by the test at the step its mode prints. */
async function startDriver(mode: string, options: string[] = [], program: string[] = [], pause?: string) {
  const child = spawn(process.execPath, [driver, pause ? testHelper : releaseHelper, lockPath, mode, ...options, ...(program.length ? ["--", ...program] : [])], {
    stdio: ["ignore", "pipe", "inherit"],
    env: pause ? pauseEnv(pause) : process.env,
  });
  track(child.pid);
  const line = await new LineReader(child.stdout!).next();
  assert.ok(line, `driver ${mode} printed nothing`);
  return { pid: child.pid!, line, exited: new Promise((done) => child.on("exit", done)) };
}

async function killDriver(driverRun: { pid: number; exited: Promise<unknown> }) {
  process.kill(driverRun.pid, "SIGKILL");
  await driverRun.exited;
}

const identity = (value: Json | null) => {
  assert.ok(value && value.ok === true, `expected an identity, got ${JSON.stringify(value)}`);
  for (const key of ["pid", "pgid", "startSec", "startUsec"]) assert.equal(typeof value[key], "number", key);
  return value as Json & { pid: number; pgid: number; startSec: number; startUsec: number; role: string };
};

// Prints the program's PID, group and SIGPIPE disposition (Perl reads inherited dispositions
// into %SIG), then every open descriptor above 2 (found with dup, which needs no access mode).
const inspectProgram = [
  "/usr/bin/perl",
  "-MPOSIX",
  "-e",
  'my @open; for my $fd (3..64) { my $copy = POSIX::dup($fd); if (defined $copy) { push @open, $fd; POSIX::close($copy) } } ' +
    'printf "pid=%d pgid=%d sigpipe=%s\\nfds=%s\\n", $$, getpgrp(), ($SIG{PIPE} || "DEFAULT"), "@open"',
];
const parseInspection = async (stdout: LineReader | null) => {
  assert.ok(stdout);
  const first = (await stdout.nextLine()) ?? "";
  const fds = ((await stdout.nextLine()) ?? "").replace(/^fds=/, "").trim();
  const [, pid, pgid, sigpipe] = /^pid=(\d+) pgid=(\d+) sigpipe=(\S+)$/.exec(first) ?? [];
  return { pid: Number(pid), pgid: Number(pgid), sigpipe, fds: fds === "" ? [] : fds.split(/\s+/).map(Number) };
};

describe("lease-helper", { skip: supported ? false : "the lease helper is macOS arm64 only" }, () => {
  test("both builds exist", () => {
    for (const binary of [releaseHelper, testHelper]) assert.ok(existsSync(binary), `Missing ${binary}; run npm run build:helper`);
  });

  test("version reports the protocol", () => {
    const result = spawnSync(releaseHelper, ["version"], { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.deepEqual(JSON.parse(result.stdout), { ok: true, protocol: 2 });
  });

  test("procinfo reports kernel identity, other accounts' processes and missing PIDs", () => {
    const child = spawn("/bin/sleep", ["30"], { stdio: "ignore", detached: true });
    const pid = track(child.pid);
    try {
      const result = spawnSync(releaseHelper, ["procinfo", String(pid), "1", "99999999"], { encoding: "utf8" });
      assert.equal(result.status, 0);
      const [mine, launchd, missing] = result.stdout.trim().split("\n").map((line) => JSON.parse(line) as Json);
      assert.equal(mine.pid, pid);
      assert.equal(mine.alive, true);
      assert.equal(mine.inspectable, true);
      assert.equal(mine.ppid, process.pid);
      assert.equal(mine.pgid, pid);
      assert.equal(mine.path, "/bin/sleep");
      const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { ...process.env, TZ: "UTC", LC_ALL: "C" } }).stdout.trim();
      assert.equal(Math.floor(Date.parse(`${ps} UTC`) / 1000), mine.startSec);
      assert.ok(Number.isInteger(mine.startUsec) && (mine.startUsec as number) >= 0 && (mine.startUsec as number) < 1_000_000);
      assert.deepEqual(launchd, { pid: 1, alive: true, inspectable: false });
      assert.deepEqual(missing, { pid: 99999999, alive: false });
    } finally {
      process.kill(pid, "SIGKILL");
    }
  });

  test("usage errors exit 2 without acting", () => {
    const fd = openLock();
    try {
      const cases: string[][] = [
        [],
        ["unknown"],
        ["lock", "--fd", "3"],
        ["lock", "--fd", "9", "--timeout-ms", "10"],
        ["lock", "--fd", "3", "--timeout-ms", "-1"],
        ["launch", "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", "--", "relative/program"],
        ["launch", "--lock-fd", "3", "--report-fd", "3", "--permit-fd", "5", "--exec-error-fd", "6", "--", "/bin/echo"],
        ["hold", "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6"],
        // hold requires a positive time limit; launch takes none.
        ["hold", "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", "--", "/bin/echo"],
        ["hold", "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", "--timeout-ms", "0", "--", "/bin/echo"],
        ["launch", "--lock-fd", "3", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", "--timeout-ms", "100", "--", "/bin/echo"],
        ["procinfo"],
        ["procinfo", "12", "x"],
        ["procinfo", "0"],
        ["hold", "--lock-fd", "2", "--report-fd", "4", "--permit-fd", "5", "--exec-error-fd", "6", "--timeout-ms", "100", "--", "/bin/echo"],
      ];
      for (const args of cases) {
        const result = spawnSync(releaseHelper, args, { stdio: ["ignore", "pipe", "pipe", fd, "pipe", "pipe", "pipe"], encoding: "utf8" });
        assert.equal(result.status, 2, args.join(" "));
        assert.equal(JSON.parse(result.stdout).error, "usage", args.join(" "));
      }
    } finally {
      closeSync(fd);
    }
  });

  describe("lock", () => {
    test("the lock outlives the helper in Node's descriptor and frees when Node closes it", async () => {
      const fd = openLock();
      await acquire(fd);
      assert.equal(await lockFree(), false);
      closeSync(fd);
      assert.equal(await lockFree(), true);
    });

    test("a contender times out with an explicit result", async () => {
      const holder = openLock();
      const contender = openLock();
      try {
        await acquire(holder);
        const started = Date.now();
        const result = await runLock(releaseHelper, contender, 150).done;
        assert.deepEqual(result.output, { ok: false, error: "timeout" });
        assert.equal(result.code, 1);
        assert.ok(Date.now() - started >= 150);
      } finally {
        closeSync(holder);
        closeSync(contender);
      }
    });

    test("an N-way race has exactly one winner", async () => {
      const fds = Array.from({ length: 8 }, openLock);
      try {
        const results = await Promise.all(fds.map((fd) => runLock(releaseHelper, fd, 200).done));
        assert.equal(results.filter((result) => result.output?.ok === true).length, 1);
        assert.equal(results.filter((result) => result.output?.error === "timeout").length, 7);
      } finally {
        fds.forEach((fd) => closeSync(fd));
      }
    });

    test("a timeout racing the holder's release reports the state it leaves", async () => {
      for (let round = 0; round < 10; round++) {
        const holder = openLock();
        const contender = openLock();
        await acquire(holder);
        setTimeout(() => closeSync(holder), 40);
        const result = await runLock(releaseHelper, contender, 40).done;
        await new Promise((done) => setTimeout(done, 20));
        // Success means the contender's description holds the lock; a timeout means it does not.
        assert.equal(await lockFree(), result.output?.ok !== true, JSON.stringify(result.output));
        closeSync(contender);
      }
    });

    test("a helper killed while contending takes nothing", async () => {
      const holder = openLock();
      const contender = openLock();
      try {
        await acquire(holder);
        const run = runLock(testHelper, contender, 10_000);
        track(run.pid);
        await new Promise((done) => setTimeout(done, 50));
        process.kill(run.pid, "SIGKILL");
        assert.equal((await run.done).signal, "SIGKILL");
        closeSync(holder);
        assert.equal(await lockFree(), true);
      } finally {
        for (const fd of [holder, contender]) {
          try {
            closeSync(fd);
          } catch {
            // Already closed by the test body.
          }
        }
      }
    });

    test("a helper killed after acquiring leaves the lock with Node until Node closes", async () => {
      const fd = openLock();
      const run = runLock(testHelper, fd, 1_000, pauseEnv("lock-acquired"));
      track(run.pid);
      await waitPaused(run.pid);
      process.kill(run.pid, "SIGKILL");
      const result = await run.done;
      assert.equal(result.output, null, "no success was reported");
      assert.equal(await lockFree(), false, "Node must close its descriptor on this failure path");
      closeSync(fd);
      assert.equal(await lockFree(), true);
    });

    test("a SIGKILLed holder process frees the lock", async () => {
      const holder = await startDriver("hold-lock");
      assert.deepEqual(holder.line, { held: true });
      assert.equal(await lockFree(), false);
      await killDriver(holder);
      assert.equal(await lockFree(), true);
    });

    test("parent death during contention frees the lock once the orphaned helper finishes", async () => {
      const holder = openLock();
      await acquire(holder);
      const contending = await startDriver("contend", ["2000"]);
      const helperPid = track(contending.line.helperPid);
      await killDriver(contending);
      closeSync(holder);
      await waitGone(helperPid);
      assert.equal(await lockFree(), true);
    });

    test("the release build ignores pause points", async () => {
      const fd = openLock();
      try {
        const result = await runLock(releaseHelper, fd, 0, pauseEnv("lock-acquired")).done;
        assert.deepEqual(result.output, { ok: true });
      } finally {
        closeSync(fd);
      }
    });
  });

  describe("launch", () => {
    test("the program becomes the reported PID, leads its own group and inherits no descriptor or ignored SIGPIPE", async () => {
      const fd = openLock();
      await acquire(fd);
      const launch = startHandoff(releaseHelper, "launch", fd, inspectProgram);
      closeSync(fd);
      const report = identity(await launch.report.next());
      assert.equal(report.role, "launch");
      assert.equal(report.pid, launch.child.pid);
      assert.equal(report.pgid, report.pid);
      assert.ok(Math.abs(report.startSec - Date.now() / 1000) < 30);
      assert.ok(report.startUsec >= 0 && report.startUsec < 1_000_000);
      launch.grant();
      const seen = await parseInspection(launch.stdout);
      assert.equal(seen.pid, report.pid);
      assert.equal(seen.pgid, report.pid);
      assert.deepEqual(seen.fds, []);
      assert.equal(seen.sigpipe, "DEFAULT", "SIGPIPE disposition restored before exec");
      assert.equal(await launch.execError, "");
      assert.equal((await launch.exit).code, 0);
    });

    test("the lock is held until exec and never after", async () => {
      const fd = openLock();
      await acquire(fd);
      const launch = startHandoff(releaseHelper, "launch", fd, ["/bin/sleep", "30"], { programStdout: "ignore" });
      const report = identity(await launch.report.next());
      track(report.pid);
      closeSync(fd);
      assert.equal(await lockFree(), false, "the helper's inherited copy holds the lock before exec");
      launch.grant();
      assert.equal(await launch.execError, "", "exec succeeded");
      assert.equal(await lockFree(), true);
      process.kill(report.pid, "SIGKILL");
    });

    test("EOF on the permit pipe exits 3 without exec", async () => {
      const ran = marker("refused");
      const fd = openLock();
      await acquire(fd);
      const launch = startHandoff(releaseHelper, "launch", fd, ["/usr/bin/touch", ran]);
      identity(await launch.report.next());
      launch.refuse();
      assert.equal((await launch.exit).code, 3);
      assert.equal(await launch.execError, "");
      assert.equal(existsSync(ran), false);
      closeSync(fd);
      assert.equal(await lockFree(), true);
    });

    test("exec failure is reported on the exec-error pipe", async () => {
      const fd = openLock();
      await acquire(fd);
      const launch = startHandoff(releaseHelper, "launch", fd, [join(workspace, "missing-program")]);
      identity(await launch.report.next());
      launch.grant();
      assert.deepEqual(JSON.parse(await launch.execError), { ok: false, error: "exec", errno: 2 });
      assert.equal((await launch.exit).code, 127);
      closeSync(fd);
      assert.equal(await lockFree(), true);
    });

    test("a helper killed after permission and before exec closes the exec-error pipe with no report", async () => {
      const ran = marker("killed-before-exec");
      const fd = openLock();
      await acquire(fd);
      const launch = startHandoff(testHelper, "launch", fd, ["/usr/bin/touch", ran], {
        env: pauseEnv("launch-before-exec"),
      });
      const report = identity(await launch.report.next());
      track(report.pid);
      closeSync(fd);
      launch.grant();
      await waitPaused(report.pid);
      assert.equal(await lockFree(), false, "still held before exec");
      process.kill(report.pid, "SIGKILL");
      assert.equal((await launch.exit).signal, "SIGKILL");
      // Same observation as a successful exec: the caller must treat it as "possibly launched".
      assert.equal(await launch.execError, "");
      assert.equal(existsSync(ran), false);
      assert.equal(await lockFree(), true);
    });

    test("parent death before permission aborts the launch", async () => {
      const ran = marker("parent-died");
      const pending = await startDriver("launch-pending", [], ["/usr/bin/touch", ran]);
      const report = identity(pending.line.report as Json);
      track(report.pid);
      await killDriver(pending);
      await waitGone(report.pid);
      assert.equal(existsSync(ran), false);
      assert.equal(await lockFree(), true);
    });

    test("parent death after permission leaves the program running without the lock", async () => {
      const granted = await startDriver("launch-grant", [], ["/bin/sleep", "30"]);
      const report = identity(granted.line.report as Json);
      track(report.pid);
      await waitFor(() => spawnSync("ps", ["-o", "comm=", "-p", String(report.pid)], { encoding: "utf8" }).stdout.includes("sleep"), "exec");
      await killDriver(granted);
      assert.ok(alive(report.pid));
      assert.equal(await lockFree(), true);
      process.kill(report.pid, "SIGKILL");
    });

    test("parent death between permission and exec keeps the lock until exec, then frees it", async () => {
      const granted = await startDriver("launch-grant", [], ["/bin/sleep", "30"], "launch-before-exec");
      const report = identity(granted.line.report as Json);
      track(report.pid);
      await waitPaused(report.pid);
      await killDriver(granted);
      assert.equal(await lockFree(), false, "the helper's inherited copy still holds the lock");
      resume(report.pid);
      await waitFor(() => spawnSync("ps", ["-o", "comm=", "-p", String(report.pid)], { encoding: "utf8" }).stdout.includes("sleep"), "exec");
      await waitFor(lockFree, "the lock to be released by exec");
      process.kill(report.pid, "SIGKILL");
    });

    test("a descendant keeps the recorded group non-empty after the launched PID exits", async () => {
      const fd = openLock();
      await acquire(fd);
      const launch = startHandoff(releaseHelper, "launch", fd, ["/bin/sh", "-c", "/bin/sleep 30 & echo $!; exit 0"]);
      closeSync(fd);
      const report = identity(await launch.report.next());
      launch.grant();
      const descendant = track(Number(await launch.stdout!.nextLine()));
      assert.equal((await launch.exit).code, 0);
      assert.ok(groupMembers(report.pgid).includes(descendant), "the group check must keep the reservation");
      process.kill(descendant, "SIGKILL");
      await waitGone(descendant);
      assert.deepEqual(groupMembers(report.pgid), []);
    });
  });

  describe("hold", () => {
    test("the child leads its own group and inherits only stdio and the lock", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(releaseHelper, "hold", fd, inspectProgram);
      closeSync(fd);
      const helper = identity(await hold.report.next());
      const child = identity(await hold.report.next());
      assert.equal(helper.role, "helper");
      assert.equal(helper.pid, hold.child.pid);
      assert.equal(child.role, "child");
      assert.equal(child.pgid, child.pid);
      assert.notEqual(child.pgid, helper.pgid);
      hold.grant();
      const seen = await parseInspection(hold.stdout);
      assert.equal(seen.pid, child.pid);
      assert.equal(seen.pgid, child.pid);
      assert.deepEqual(seen.fds, [3]);
      assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", code: 0 });
      assert.equal((await hold.exit).code, 0);
      assert.equal(await lockFree(), true);
    });

    test("the program's exit code and signal are reported and mirrored", async () => {
      for (const [script, line, code] of [
        ["exit 7", { ok: true, role: "exit", code: 7 }, 7],
        ["kill -TERM $$", { ok: true, role: "exit", signal: 15 }, 143],
      ] as const) {
        const fd = openLock();
        await acquire(fd);
        const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", script]);
        closeSync(fd);
        await hold.report.next();
        await hold.report.next();
        hold.grant();
        assert.deepEqual(await hold.report.next(), line);
        assert.equal((await hold.exit).code, code);
      }
    });

    test("a command past its time limit has its group terminated, then killed if it ignores SIGTERM", async () => {
      for (const [script, signal] of [
        ["/bin/sleep 30 & wait", 15],
        ["trap '' TERM; /bin/sleep 30 & wait", 9],
      ] as const) {
        const fd = openLock();
        await acquire(fd);
        const started = Date.now();
        const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", script], { timeoutMs: 300 });
        closeSync(fd);
        await hold.report.next();
        const child = identity(await hold.report.next());
        hold.grant();
        assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", timedOut: true, signal });
        assert.equal((await hold.exit).code, 4);
        assert.ok(Date.now() - started < (signal === 9 ? 15_000 : 5_000));
        assert.deepEqual(groupMembers(child.pgid), []);
        assert.equal(await lockFree(), true);
      }
    });

    test("a descendant left in the group after the program exits is killed, so it cannot keep the lock", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", "/bin/sleep 30 & exit 0"]);
      closeSync(fd);
      await hold.report.next();
      const child = identity(await hold.report.next());
      hold.grant();
      assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", code: 0 });
      assert.equal((await hold.exit).code, 0);
      await waitFor(() => groupMembers(child.pgid).length === 0, "the group to empty");
      assert.equal(await lockFree(), true);
    });

    test("the program starts with default signal handling and survives nothing sent to Node's group", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", "trap - TERM; /bin/sleep 30 & wait"], { timeoutMs: 60_000 });
      closeSync(fd);
      const helper = identity(await hold.report.next());
      const child = identity(await hold.report.next());
      const nodeGroup = Number(spawnSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).stdout.trim());
      assert.notEqual(helper.pgid, nodeGroup, "the helper left Node's process group");
      hold.grant();
      // A terminal-style signal to the helper is ignored; the program's own TERM ends it.
      process.kill(hold.child.pid!, "SIGTERM");
      process.kill(child.pid, "SIGTERM");
      assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", signal: 15 });
      assert.equal((await hold.exit).code, 143);
    });

    test("an inherited ignored SIGCHLD does not let a leftover descendant keep the lock", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", "/bin/sleep 30 & exit 0"], { ignoreSigchld: true });
      closeSync(fd);
      await hold.report.next();
      const child = identity(await hold.report.next());
      hold.grant();
      assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", code: 0 });
      await hold.exit;
      await waitFor(() => groupMembers(child.pgid).length === 0, "the group to empty");
      assert.equal(await lockFree(), true);
    });

    // The test build's LEASE_HELPER_SPARE_GROUP skips the helper's group SIGKILLs, standing
    // in for members that survive SIGKILL (an uninterruptible kernel wait).
    const spare = { ...process.env, LEASE_HELPER_SPARE_GROUP: "1" };

    test("a group member that survives the kills is reported, and the exited child is not counted", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(testHelper, "hold", fd, ["/bin/sh", "-c", "/bin/sleep 30 & exit 0"], { env: spare });
      closeSync(fd);
      await hold.report.next();
      const child = identity(await hold.report.next());
      hold.grant();
      try {
        assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", code: 0, groupSurvivors: 1 });
        await hold.exit;
      } finally {
        try { process.kill(-child.pgid, "SIGKILL"); } catch { /* already gone */ }
      }
    });

    test("the survivor wait ends at its time limit even when each sleep runs long", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(testHelper, "hold", fd, ["/bin/sh", "-c", "/bin/sleep 30 & exit 0"], { env: { ...spare, LEASE_HELPER_CLEAR_PAUSE_MS: "40" } });
      closeSync(fd);
      await hold.report.next();
      const child = identity(await hold.report.next());
      hold.grant();
      const started = performance.now();
      try {
        // The limit is 5 s; 500 sleeps of 40 ms would take 20 s.
        assert.deepEqual(await hold.report.next(9_000), { ok: true, role: "exit", code: 0, groupSurvivors: 1 });
        assert.ok(performance.now() - started >= 4_900, "the full limit is still waited");
        await hold.exit;
      } finally {
        try { process.kill(-child.pgid, "SIGKILL"); } catch { /* already gone */ }
      }
    });

    test("a child that survives the kills is left unreaped and the helper still reports and exits", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(testHelper, "hold", fd, ["/usr/bin/perl", "-e", '$SIG{TERM}="IGNORE"; sleep 30'], { env: spare, timeoutMs: 300 });
      closeSync(fd);
      await hold.report.next();
      const child = identity(await hold.report.next());
      hold.grant();
      try {
        // SIGTERM grace (5 s) plus the SIGKILL retries (5 s) come first.
        assert.deepEqual(await hold.report.next(15_000), { ok: true, role: "exit", timedOut: true, groupSurvivors: 1 });
        assert.equal((await hold.exit).code, 4);
      } finally {
        try { process.kill(-child.pgid, "SIGKILL"); } catch { /* already gone */ }
      }
    });

    test("a command whose group empties reports no survivors", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", "/bin/sleep 30 & /bin/sleep 30 & /bin/sleep 30 & /bin/sleep 30 & exit 0"]);
      closeSync(fd);
      await hold.report.next();
      await hold.report.next();
      hold.grant();
      assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", code: 0 });
      await hold.exit;
    });

    test("refusal and exec failure never run the program", async () => {
      const ran = marker("hold-refused");
      for (const [program, refuse, code] of [
        [["/usr/bin/touch", ran], true, 3],
        [[join(workspace, "missing-program")], false, 127],
      ] as const) {
        const fd = openLock();
        await acquire(fd);
        const hold = startHandoff(releaseHelper, "hold", fd, [...program]);
        closeSync(fd);
        await hold.report.next();
        await hold.report.next();
        if (refuse) hold.refuse();
        else hold.grant();
        assert.deepEqual(await hold.report.next(), { ok: true, role: "exit", code });
        assert.equal((await hold.exit).code, code);
        const execError = await hold.execError;
        if (refuse) assert.equal(execError, "");
        else assert.deepEqual(JSON.parse(execError), { ok: false, error: "exec", errno: 2 });
        assert.equal(await lockFree(), true);
      }
      assert.equal(existsSync(ran), false);
    });

    test("the lock stays held by the program and its descendants after Node and the helper die", async () => {
      const descendantFile = marker("descendant");
      const holding = await startDriver("hold", [], ["/bin/sh", "-c", '/bin/sleep 30 & echo $! > "$0"; wait', descendantFile]);
      const helper = identity(holding.line.helper as Json);
      const child = identity(holding.line.child as Json);
      track(helper.pid);
      track(child.pid);
      await waitFor(() => existsSync(descendantFile) && readFileSync(descendantFile, "utf8").trim() !== "", "the descendant");
      const descendant = track(Number(readFileSync(descendantFile, "utf8")));
      await killDriver(holding);
      process.kill(helper.pid, "SIGKILL");
      await waitGone(helper.pid);
      assert.equal(await lockFree(), false, "the program holds the lock");
      process.kill(child.pid, "SIGKILL");
      await waitGone(child.pid);
      assert.equal(await lockFree(), false, "the descendant holds the lock");
      assert.ok(groupMembers(child.pgid).includes(descendant));
      process.kill(descendant, "SIGKILL");
      await waitGone(descendant);
      assert.equal(await lockFree(), true);
    });

    test("a descendant that leaves the group still holds the lock", async () => {
      const fd = openLock();
      await acquire(fd);
      // The shell exits only after the descendant has left the group, so the helper's
      // cleanup of the group cannot reach it.
      const left = marker("left-group");
      const hold = startHandoff(releaseHelper, "hold", fd, ["/bin/sh", "-c", `/usr/bin/perl -MPOSIX -e 'POSIX::setsid(); open(my $f, ">", $ARGV[0]); close $f; sleep 30' "$0" & echo $!; while [ ! -e "$0" ]; do /bin/sleep 0.01; done; exit 0`, left]);
      closeSync(fd);
      await hold.report.next();
      const child = identity(await hold.report.next());
      hold.grant();
      const escaped = track(Number(await hold.stdout!.nextLine()));
      await hold.exit;
      await waitFor(() => groupMembers(child.pgid).length === 0, "the descendant to leave the group");
      assert.ok(alive(escaped));
      assert.equal(await lockFree(), false, "the inherited lock keeps the reservation despite an empty group");
      process.kill(escaped, "SIGKILL");
      await waitGone(escaped);
      assert.equal(await lockFree(), true);
    });

    test("parent death between permission and exec leaves the held program holding the lock", async () => {
      const holding = await startDriver("hold", [], ["/bin/sleep", "30"], "hold-before-exec");
      const helper = identity(holding.line.helper as Json);
      const child = identity(holding.line.child as Json);
      track(helper.pid);
      track(child.pid);
      await waitPaused(child.pid);
      await killDriver(holding);
      assert.equal(await lockFree(), false);
      resume(child.pid);
      await waitFor(() => spawnSync("ps", ["-o", "comm=", "-p", String(child.pid)], { encoding: "utf8" }).stdout.includes("sleep"), "exec");
      // The helper parent also holds the lock; remove it so only the program can.
      process.kill(helper.pid, "SIGKILL");
      await waitGone(helper.pid);
      assert.equal(await lockFree(), false, "the program inherits the lock");
      process.kill(child.pid, "SIGKILL");
      await waitGone(child.pid);
      assert.equal(await lockFree(), true);
    });

    test("a held command paused before dispatch blocks other lock takers until it exits, even after Node dies", async () => {
      const holding = await startDriver("hold", [], ["/bin/sh", "-c", "kill -STOP $$; exit 0"]);
      const helper = identity(holding.line.helper as Json);
      const child = identity(holding.line.child as Json);
      track(helper.pid);
      track(child.pid);
      await waitStopped(child.pid);
      await killDriver(holding);
      const contender = openLock();
      const attempt = await runLock(releaseHelper, contender, 200).done;
      closeSync(contender);
      assert.deepEqual(attempt.output, { ok: false, error: "timeout" });
      process.kill(child.pid, "SIGCONT");
      await waitGone(child.pid);
      await waitGone(helper.pid);
      assert.equal(await lockFree(), true);
    });

    test("a helper paused in waitpid and killed leaves the child holding the lock", async () => {
      const fd = openLock();
      await acquire(fd);
      const hold = startHandoff(testHelper, "hold", fd, ["/bin/sleep", "30"], {
        env: pauseEnv("hold-waiting"),
        programStdout: "ignore",
      });
      closeSync(fd);
      const helper = identity(await hold.report.next());
      const child = identity(await hold.report.next());
      track(child.pid);
      hold.grant();
      await waitPaused(helper.pid);
      process.kill(helper.pid, "SIGKILL");
      await hold.exit;
      assert.equal(await lockFree(), false);
      process.kill(child.pid, "SIGKILL");
      await waitGone(child.pid);
      assert.equal(await lockFree(), true);
    });
  });
});
