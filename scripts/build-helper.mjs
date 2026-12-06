// Builds the native lease helper for macOS on Apple silicon.
//
//   node scripts/build-helper.mjs          build/lease-helper and build/lease-helper-test
//   node scripts/build-helper.mjs --stage  also copy the release binary to helper/darwin-arm64/
//
// The test build adds pause points (LEASE_HELPER_TEST_HOOKS) and is never packed.
// Other platforms have no helper; the script says so and exits 0 unless --stage was asked.
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const helperSupported = process.platform === 'darwin' && process.arch === 'arm64';
const stagedHelper = join('helper', 'darwin-arm64', 'lease-helper');

const stage = process.argv.includes('--stage');
if (!helperSupported) {
  if (stage) throw new Error(`The lease helper builds only on macOS arm64, not ${process.platform}-${process.arch}`);
  console.log(`Skipped: the lease helper is macOS arm64 only (${process.platform}-${process.arch}).`);
  process.exit(0);
}
const flags = ['-O2', '-Wall', '-Wextra', '-Werror', '-arch', 'arm64', '-mmacosx-version-min=13.0'];
const build = (output, extra = []) => {
  execFileSync('cc', [...flags, ...extra, '-o', output, join('native', 'lease-helper.c')], { stdio: 'inherit' });
  execFileSync('codesign', ['--force', '--sign', '-', output], { stdio: 'inherit' });
};
mkdirSync('build', { recursive: true });
build(join('build', 'lease-helper'));
build(join('build', 'lease-helper-test'), ['-DLEASE_HELPER_TEST_HOOKS']);
if (stage) {
  mkdirSync(join('helper', 'darwin-arm64'), { recursive: true });
  copyFileSync(join('build', 'lease-helper'), stagedHelper);
  chmodSync(stagedHelper, 0o755);
  console.log(`Staged ${stagedHelper}`);
}
