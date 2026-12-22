import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { closeSync, copyFileSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const manifest = JSON.parse(readFileSync('package.json', 'utf8'));
const skillFiles = [
  '.agents/skills/create-android-emulator/SKILL.md',
  '.agents/skills/create-android-emulator/agents/openai.yaml',
];
// --with-helper packs the candidate archive with the signed macOS arm64 lease helper:
// `npm run prepack` (which deletes any staged helper), stage a fresh helper outside
// dist/, then `npm pack --ignore-scripts`. Without it, the archive must have no helper.
const withHelper = process.argv.includes('--with-helper');
const destinationArgument = process.argv.slice(2).find((argument) => argument !== '--with-helper');
const helperPath = 'helper/darwin-arm64/lease-helper';
assert.equal(manifest.name, '@androperator/emulator');
if (withHelper) {
  assert.ok(process.platform === 'darwin' && process.arch === 'arm64', '--with-helper needs macOS arm64');
}
if (process.env.RELEASE_TAG) {
  assert.match(process.env.RELEASE_TAG, /^v\d+\.\d+\.\d+$/);
  assert.equal(process.env.RELEASE_TAG, `v${manifest.version}`);
  // Without the helper every guarded command refuses on Apple silicon.
  assert.ok(withHelper, 'A release archive must include the lease helper: pack with --with-helper on macOS arm64');
}
const temporary = mkdtempSync(join(tmpdir(), 'emulator-release-'));
const run = (command, args, cwd = process.cwd()) => execFileSync(command, args, { cwd, encoding: 'utf8' });
try {
  if (withHelper) {
    run('npm', ['run', 'prepack']);
    run(process.execPath, ['scripts/build-helper.mjs', '--stage']);
  }
  const packArguments = ['pack', '--json', '--pack-destination', temporary, ...(withHelper ? ['--ignore-scripts'] : [])];
  const [packed] = JSON.parse(run('npm', packArguments));
  const files = packed.files.map(({ path }) => path);
  const helperEntries = files.filter((path) => path.startsWith('helper/'));
  assert.deepEqual(helperEntries, withHelper ? [helperPath] : [], 'Unexpected helper entries');
  for (const required of ['package.json', 'dist/index.js', 'dist/index.d.ts', 'dist/cli.js', 'README.md', 'LICENSE', 'NOTICE', ...skillFiles]) {
    assert.ok(files.includes(required), `Missing ${required}`);
  }
  assert.ok(files.every((path) => ['package.json', 'README.md', 'LICENSE', 'NOTICE', 'docs/provenance.md', ...skillFiles, ...helperEntries].includes(path)
    || (path.startsWith('dist/') && !path.startsWith('dist/test/') && !path.endsWith('.map'))), 'Unexpected archive contents');
  const archive = join(temporary, packed.filename);
  writeFileSync(join(temporary, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
  run('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', archive], temporary);
  for (const path of skillFiles) {
    assert.equal(readFileSync(join(temporary, 'node_modules/@androperator/emulator', path), 'utf8'), readFileSync(path, 'utf8'));
  }
  if (withHelper) verifyHelper(archive, join(temporary, 'node_modules/@androperator/emulator', helperPath));
  const cli = join(temporary, 'node_modules/.bin/androperator-emulator');
  const version = JSON.parse(run(cli, ['--version'], temporary));
  assert.equal(version.ok, true);
  assert.equal(version.data.name, manifest.name);
  assert.equal(version.data.version, manifest.version);
  run(cli, ['--help'], temporary);
  verifyPublicSurface(temporary);
  verifyLeaseReporting(cli, version.data, withHelper);
  if (destinationArgument) {
    const destination = resolve(destinationArgument);
    copyFileSync(archive, destination);
    console.log(`Validated archive: ${destination}`);
  } else {
    console.log(`Validated ${manifest.name}@${manifest.version}${withHelper ? ' with the lease helper' : ''}; archive contents and installed CLI/library passed.`);
  }
} finally {
  rmSync(temporary, { recursive: true, force: true });
}

/**
 * The installed library exports exactly scripts/public-exports.json, and no internal
 * module (the lease engine, the backend, raw lifecycle helpers) is reachable by subpath.
 */
function verifyPublicSurface(directory) {
  const expected = Object.keys(JSON.parse(readFileSync('scripts/public-exports.json', 'utf8')).exports).sort();
  const script = `
    const pkg = await import('@androperator/emulator');
    console.log(JSON.stringify(Object.keys(pkg).sort()));
    for (const path of ['dist/lease/engine.js', 'dist/lease/backend.js', 'dist/lifecycle.js', 'dist/hostToolClient.js', 'dist/index.js']) {
      try { await import('@androperator/emulator/' + path); throw new Error('reachable: ' + path); }
      catch (error) { if (error.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED') throw error; }
    }`;
  const actual = JSON.parse(run(process.execPath, ['--input-type=module', '-e', script], directory));
  assert.deepEqual(actual, expected, 'The packed library exports differ from scripts/public-exports.json');
}

/** `lease` is advertised only with a working helper; without one, lease commands refuse. */
function verifyLeaseReporting(cli, versionData, helperPresent) {
  const supportedMac = process.platform === 'darwin' && process.arch === 'arm64';
  assert.equal(versionData.capabilities.includes('lease'), supportedMac && helperPresent, 'lease capability');
  assert.equal(versionData.leaseSchema, supportedMac && helperPresent ? 2 : undefined, 'leaseSchema');
  assert.equal(typeof versionData.leaseRoot, 'string', 'leaseRoot');
  if (helperPresent) return; // Never touch this account's real lease root from a release check.
  const refused = spawnSync(cli, ['lease', 'status'], { encoding: 'utf8' });
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(JSON.parse(refused.stdout).error.code, supportedMac ? 'LEASE_HELPER_UNAVAILABLE' : 'LEASE_UNSUPPORTED_PLATFORM');
}

/** Checks the helper in the final archive and as installed from it. */
function verifyHelper(archive, installed) {
  const listing = run('tar', ['-tvzf', archive, `package/${helperPath}`]).trim().split('\n');
  assert.equal(listing.length, 1, 'Expected one helper entry');
  assert.match(listing[0], /^-rwxr-xr-x /, `Archive entry mode: ${listing[0]}`);
  assert.equal(statSync(installed).mode & 0o777, 0o755, 'Installed helper mode');
  assert.equal(run('lipo', ['-archs', installed]).trim(), 'arm64', 'Helper architectures');
  run('codesign', ['--verify', '--strict', installed]);
  assert.deepEqual(JSON.parse(run(installed, ['version'])), { ok: true, protocol: 2 });
  const lockFile = join(temporary, 'fleet.lock');
  writeFileSync(lockFile, '');
  const fd = openSync(lockFile, 'r+');
  try {
    const locked = spawnSync(installed, ['lock', '--fd', '3', '--timeout-ms', '0'], { stdio: ['ignore', 'pipe', 'inherit', fd], encoding: 'utf8' });
    assert.equal(locked.status, 0, 'Installed helper lock');
    assert.deepEqual(JSON.parse(locked.stdout), { ok: true });
  } finally {
    closeSync(fd);
  }
}
