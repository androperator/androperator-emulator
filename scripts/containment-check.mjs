// Real launcher containment check for the lease helper (development only, never packed).
//
//   npm run build && npm run build:helper
//   node scripts/containment-check.mjs --avd NAME --port 5580 [--sdk PATH] [--boot-timeout-s 240]
//     [--emulator-arg ARG ...]   extra launcher options, e.g. --emulator-arg -crash-report-mode
//                                --emulator-arg disabled (recorded in the result)
//
// Launches the SDK emulator launcher through `lease-helper launch` for a stopped AVD
// the caller is entitled to use, samples the process table until the guest boots,
// then shuts it down through the console (`adb emu kill`). It reports whether every
// process the launch created stayed in the recorded process group, with the SHA-256
// of the launcher and its QEMU binary. Only fingerprint pairs that pass may later join
// the containment allowlist, together with the launch options they were checked with.
//
// Limits: the process table is sampled every 250 ms, and a process is attributed to the
// launch only by ancestry or, once reparented, by an executable under $SDK/emulator. A
// short-lived process that leaves the group from outside that directory can go unseen.
// Another emulator started on this host during the run is counted as a violation and a
// survivor (a false "not contained"), so run it while no one else is launching emulators.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runLock, startHandoff } from '../dist/test/fixtures/leaseHelperProcess.js';

const option = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index < 0 ? fallback : process.argv[index + 1];
};
const avd = option('avd');
const port = Number(option('port', '5580'));
if (!avd || !Number.isInteger(port) || port < 5554 || port % 2) throw new Error('Usage: --avd NAME --port EVEN_PORT');
const sdk = option('sdk', process.env.ANDROID_HOME ?? process.env.ANDROID_SDK_ROOT ?? join(homedir(), 'Library/Android/sdk'));
const bootTimeoutMs = Number(option('boot-timeout-s', '240')) * 1000;
const launcher = join(sdk, 'emulator', 'emulator');
const adb = join(sdk, 'platform-tools', 'adb');
const helper = resolve('build', 'lease-helper');
const extraArgs = process.argv.flatMap((argument, index) => (process.argv[index - 1] === '--emulator-arg' ? [argument] : []));
const launchArgv = [launcher, '-avd', avd, '-port', String(port), '-no-window', '-no-audio', '-no-snapshot', '-no-boot-anim', '-read-only', ...extraArgs];
const serial = `emulator-${port}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');

function processes() {
  return spawnSync('ps', ['-axo', 'pid=,ppid=,pgid=,stat=,comm='], { encoding: 'utf8' }).stdout.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!match || match[4].startsWith('Z')) return [];
    return [{ pid: Number(match[1]), ppid: Number(match[2]), pgid: Number(match[3]), comm: match[5].trim() }];
  });
}
const adbOutput = (...args) => spawnSync(adb, ['-s', serial, ...args], { encoding: 'utf8', timeout: 10_000 }).stdout?.trim() ?? '';

const before = new Set(processes().map(({ pid }) => pid));
assert(adbOutput('get-state') === '', `${serial} is already in use`);
const workspace = mkdtempSync(join(tmpdir(), 'containment-'));
const lockPath = join(workspace, 'fleet.lock');
writeFileSync(lockPath, '');
const fd = openSync(lockPath, 'r+');
const seen = new Map();
const violations = new Map();
let pgid;
try {
  const locked = await runLock(helper, fd, 1000).done;
  assert(locked.output?.ok === true, 'could not take the test lock');
  const launch = startHandoff(helper, 'launch', fd, launchArgv, { programStdout: 'ignore' });
  closeSync(fd);
  const report = await launch.report.next();
  assert(report?.ok === true, `launch report ${JSON.stringify(report)}`);
  pgid = report.pgid;
  launch.grant();
  assert((await launch.execError) === '', 'exec failed');

  // A process belongs to the launch if it descends from the launched PID, or is a new
  // process naming the SDK emulator directory (catches one reparented after leaving).
  const sample = () => {
    const table = processes();
    const byParent = new Map();
    for (const entry of table) byParent.set(entry.ppid, [...(byParent.get(entry.ppid) ?? []), entry]);
    const descendants = [];
    const queue = table.filter(({ pid }) => pid === report.pid);
    while (queue.length) {
      const entry = queue.shift();
      descendants.push(entry);
      queue.push(...(byParent.get(entry.pid) ?? []));
    }
    const strays = table.filter(({ pid, comm }) => !before.has(pid) && comm.startsWith(join(sdk, 'emulator')));
    for (const entry of [...descendants, ...strays]) {
      seen.set(entry.pid, entry);
      if (entry.pgid !== pgid) violations.set(entry.pid, entry);
    }
  };
  const deadline = Date.now() + bootTimeoutMs;
  let booted = false;
  while (Date.now() < deadline) {
    sample();
    if (!booted && adbOutput('shell', 'getprop', 'sys.boot_completed') === '1') {
      booted = true;
      // Keep sampling briefly after boot for late helpers (crash handlers and so on).
      for (let i = 0; i < 40; i++) {
        sample();
        await sleep(250);
      }
      break;
    }
    await sleep(250);
  }
  const qemu = [...seen.values()].find(({ comm }) => /qemu-system-/.test(comm));
  execFileSync(adb, ['-s', serial, 'emu', 'kill'], { stdio: 'ignore', timeout: 30_000 });
  const stopDeadline = Date.now() + 90_000;
  while (Date.now() < stopDeadline && processes().some(({ pid, pgid: group }) => group === pgid || seen.has(pid))) {
    sample();
    await sleep(250);
  }
  const survivors = processes().filter(({ pid }) => seen.has(pid));
  const result = {
    avd,
    serial,
    arch: process.arch,
    macos: execFileSync('sw_vers', ['-productVersion'], { encoding: 'utf8' }).trim(),
    launchArgv,
    emulatorVersion: execFileSync(launcher, ['-version'], { encoding: 'utf8' }).split('\n')[0].trim(),
    launcher: { path: launcher, sha256: sha256(launcher) },
    qemu: qemu ? { path: qemu.comm, sha256: sha256(qemu.comm) } : null,
    booted,
    processes: [...seen.values()].map(({ pid, pgid: group, comm }) => ({ pid, inGroup: group === pgid, comm })),
    violations: [...violations.values()],
    survivors,
    contained: booted && qemu !== undefined && violations.size === 0 && survivors.length === 0,
  };
  console.log(JSON.stringify(result, null, 2));
  process.exitCode = result.contained ? 0 : 1;
} finally {
  rmSync(workspace, { recursive: true, force: true });
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}
