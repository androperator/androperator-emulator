// Real launcher containment check for the lease helper (development only, never packed).
//
//   npm run build && npm run build:helper
//   node scripts/containment-check.mjs --avd NAME --port 5580 [--sdk PATH] [--boot-timeout-s 240]
//     [--emulator-arg ARG ...]   extra launcher options, e.g. --emulator-arg -crash-report-mode
//                                --emulator-arg disabled (recorded in the result)
//     [--exact-options]          use only the --emulator-arg options (a managed start's exact list)
//
// Launches the SDK emulator launcher through `lease-helper launch` for a stopped AVD
// the caller is entitled to use, samples the process table until the guest boots,
// then shuts it down through the console (`adb emu kill`). It reports whether every
// process the launch created stayed in the recorded process group, with the SHA-256
// of the launcher and its QEMU binary. Only fingerprint pairs that pass may later join
// the containment allowlist, together with the launch options they were checked with.
//
// A process is attributed to the launch if it descends from the launched PID, from any
// process already attributed, or from a current member of the recorded group, or if it
// is new and its executable (from lsof, not argv[0]; symlinks resolved) is under
// $SDK/emulator. Limits: the process table is sampled every 250 ms, so a short-lived
// process can go unseen, as can a process that leaves the group before it is sampled,
// is no longer a descendant, and runs an executable outside $SDK/emulator.
// Another emulator started on this host during the run is counted as a violation and a
// survivor (a false "not contained"), so run it while no one else is launching emulators.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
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
// --exact-options: the --emulator-arg list is the whole option list, as a managed start passes it.
const launchArgv = process.argv.includes('--exact-options')
  ? [launcher, '-avd', avd, '-port', String(port), ...extraArgs]
  : [launcher, '-avd', avd, '-port', String(port), '-no-window', '-no-audio', '-no-snapshot', '-no-boot-anim', '-read-only', ...extraArgs];
const serial = `emulator-${port}`;
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const emulatorDirectory = realpathSync(join(sdk, 'emulator')) + sep;
const executables = new Map();

/** Records each PID's executable path (the first `txt` entry lsof reports), resolved. */
function learnExecutables(pids) {
  const unknown = pids.filter((pid) => !executables.has(pid));
  if (unknown.length === 0) return;
  const output = spawnSync('lsof', ['-a', '-d', 'txt', '-Fpn', '-p', unknown.join(',')], { encoding: 'utf8' }).stdout ?? '';
  let current;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) current = Number(line.slice(1));
    else if (line.startsWith('n') && current !== undefined && !executables.has(current)) {
      let path = line.slice(1);
      try {
        path = realpathSync(path);
      } catch {
        // Keep the reported path if it cannot be resolved.
      }
      executables.set(current, path);
    }
  }
  for (const pid of unknown) if (!executables.has(pid)) executables.set(pid, null);
}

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

  const sample = () => {
    const table = processes();
    const fresh = table.filter(({ pid }) => !before.has(pid));
    learnExecutables(fresh.map(({ pid }) => pid));
    const byParent = new Map();
    for (const entry of table) byParent.set(entry.ppid, [...(byParent.get(entry.ppid) ?? []), entry]);
    const attributed = new Map();
    const queue = table.filter(({ pid, pgid: group }) => pid === report.pid || seen.has(pid) || group === pgid);
    queue.push(...fresh.filter(({ pid }) => executables.get(pid)?.startsWith(emulatorDirectory)));
    while (queue.length) {
      const entry = queue.shift();
      if (attributed.has(entry.pid)) continue;
      attributed.set(entry.pid, entry);
      queue.push(...(byParent.get(entry.pid) ?? []));
    }
    for (const entry of attributed.values()) {
      learnExecutables([entry.pid]);
      const record = { ...entry, executable: executables.get(entry.pid) ?? null };
      seen.set(entry.pid, record);
      if (entry.pgid !== pgid) violations.set(entry.pid, record);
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
  const qemu = [...seen.values()].find(({ executable }) => /qemu-system-/.test(executable ?? ''));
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
    qemu: qemu ? { path: qemu.executable, sha256: sha256(qemu.executable) } : null,
    booted,
    processes: [...seen.values()].map(({ pid, pgid: group, executable }) => ({ pid, inGroup: group === pgid, executable })),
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
