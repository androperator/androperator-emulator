# @androperator/emulator

Android SDK emulator lifecycle library and JSON CLI, extracted from Androperator.
Requires Node.js 24+, Android SDK tools (`adb`, `emulator`, `sdkmanager`,
`avdmanager`) and the Java runtime required by your SDK tools. macOS and Linux
are the initial targets. No Node runtime or native ADBuddy UI is bundled.

## Build and install locally

```sh
npm ci
npm run build
npm test
npm pack
npm install -g ./androperator-emulator-0.4.0.tgz
androperator-emulator --version
```

On macOS on Apple silicon, lifecycle commands need the native lease helper, which a
plain `npm pack` leaves out; without it they refuse `LEASE_HELPER_UNAVAILABLE`. There,
build the archive with the Xcode command-line tools installed, in place of `npm pack`:

```sh
npm run release:pack -- --with-helper ./androperator-emulator-0.4.0.tgz
```

To run `node dist/cli.js` from the checkout, stage the helper once with
`npm run build:helper -- --stage`; `npm pack` removes it again.

Install the published CLI with `npm install -g @androperator/emulator`.
Consumers can also install the packed archive without this checkout or development
dependencies.
The executable remains `androperator-emulator`. See [provenance](docs/provenance.md)
for source history and [plan](docs/plan.md) for follow-on work.

## Homebrew installation

```sh
brew install androperator/tap/emulator
brew upgrade androperator/tap/emulator
```

The executable remains `androperator-emulator`. Homebrew manages Node and uses
this package's npm release archive. Android SDK tools and Java are configured
separately. When moving from a global npm installation, first remove it with
`npm uninstall -g @androperator/emulator` to avoid executable conflicts.
New versions become available after automatic tap validation; Homebrew can
hold newly published dependencies for 24 hours. Do not upgrade a Homebrew
installation using npm.

## CLI

```sh
androperator-emulator profiles
androperator-emulator images
androperator-emulator images --installed
androperator-emulator list
androperator-emulator inspect My_AVD
androperator-emulator status
androperator-emulator download 'system-images;android-35;google_apis;arm64-v8a'
androperator-emulator create My_AVD \
  --image 'system-images;android-35;google_apis;arm64-v8a' \
  --profile pixel_7 --storage-size 12G
androperator-emulator start My_AVD --headless
androperator-emulator start My_AVD --mode quick
androperator-emulator wait emulator-5554 --timeout-ms 180000
androperator-emulator stop --serial emulator-5554
androperator-emulator delete My_AVD
```

`start` waits for the boot to complete and returns `{avdName, serial, booted,
started}`; `started` is false when the AVD was already running. `--mode cold` (the
default) skips the quickboot snapshot, `quick` loads it and `wipe` wipes user data.
`stop` takes the emulator's serial.

`--help` describes all commands. `--json` or `--output json` can appear before or
after a command; JSON is always the default. Each invocation writes exactly one
JSON document on stdout. SDK output is captured, not mixed into the response.
Exit codes: 0 success, 1 operation failure, 2 invalid command arguments.

```json
{"protocolVersion":1,"ok":true,"data":{"devices":[]}}
```

Failures have `ok: false` and `error: {code, message, hint?, details?}` instead of `data`.
Some successes have a `hint` beside `data`. Hints tell an agent the safe next step; programs
should rely on `code` and `details`.
The `--version` response identifies the package and machine protocol without SDK
access. ADBuddy can probe this command after finding the separately installed
executable; native discovery and installation UI are separate work.

### Emulator leases

On macOS on Apple silicon, agents and tools sharing a Mac lease emulators so two of
them never drive the same device. A lease names one AVD and its serial until it
expires or is released:

```sh
androperator-emulator lease acquire --purpose "checkout tests" --avd My_AVD --ttl 30m
androperator-emulator lease check --lease 1a2b3c4d --serial emulator-5554
androperator-emulator lease renew --lease 1a2b3c4d --ttl 30m
androperator-emulator lease release --lease 1a2b3c4d --stop
androperator-emulator lease status
```

Durations need a unit (`90s`, `30m`, `2h`). `lease acquire --wait 15m` waits for a free
AVD; give the command a time limit longer than `--wait` plus `--boot-timeout`, since
stopping it during a boot leaves a lease that `lease status` still lists.

Leases live in `~/.androperator/emulators`, shared by every tool on the account.
Every lifecycle command respects them: `start`, `stop`, `create`, `delete` and
`storage` refuse an AVD another holder leases. `start NAME --lease ID` and
`stop --serial S --lease ID` act as the holder. On Linux and Intel Macs the
lifecycle commands run unleased and `lease` commands fail with
`LEASE_UNSUPPORTED_PLATFORM`; `--version` lists the `lease` capability only where
leases work.

Phones can be leased too, always by name. A phone's hardware serial identifies it over
USB and Wi-Fi:

```sh
androperator-emulator lease acquire --phone R5CT0000000 --purpose "camera tests" --ttl 30m
androperator-emulator lease hold --phone R5CT0000000 --note "using it myself today"
androperator-emulator lease unhold --phone R5CT0000000
```

`hold` keeps agents off your phone: it ends the current lease and refuses new ones until
`unhold`. Leasing a phone only reads it, and gives no permission to change its data or
settings. Leases and holds bind tools that use them, on this Mac; plain `adb` ignores them.

The full interface is in [lease protocol](docs/lease-protocol.md) and
the behavior in [lease states](docs/lease-states.md).

### Creation catalogs

`profiles` returns `{profiles: [{id, name, manufacturer, tag}]}` from the SDK's
hardware definitions. Pass the stable `id` to `create --profile`; the SDK's
numeric row index is not returned. Missing manufacturer or tag values are null.

`images` queries installed and available SDK packages and returns
`{images: [{id, platform, apiLevel, tag, abi, description, installed,
installedVersion, availableVersion}]}`. `images --installed` queries only local
packages, so it does not require fetching the remote catalog. Pass `id` directly
to `create --image`. IDs use semicolons regardless of the SDK output format.
Versions remain strings; an absent installed or available version is null.
`platform` preserves the complete platform identifier, including minor versions
or preview names. `apiLevel` is the numeric major API for numeric platforms and
null for codenames. Results are sorted by ID, with each image appearing once.

These are catalogs, not compatibility recommendations. Callers must select a
suitable image/profile/host combination; do not assume every listed image runs
on this Mac. Remote queries can require network access and may take longer than
local queries. Tool or unrecognized-format failures return
`ANDROID_CATALOG_QUERY_FAILED`; empty recognized catalogs return empty arrays.
The legacy SDK table and the Android CLI shim's slash-separated table are supported.

Library consumers can call `listHardwareProfiles(config)` and
`listSystemImages(config, {installedOnly: true})`; omitting the latter option
includes available images. Neither command starts ADB or accepts licenses.
`--version` now includes `capabilities: ["catalog.profiles", "catalog.images"]`
in its data object. Consumers should treat missing capabilities as unsupported;
the JSON envelope remains protocol version 1. Earlier published versions lack
these catalog commands.

Create requires explicit image, hardware profile and storage capacity. Existing
AVDs are refused unless `--replace` is supplied, which discards existing data.
Replacement and deletion refuse running AVDs and fail closed if ADB discovery
fails or an emulator is offline/unauthorized. On macOS on Apple silicon the lease lock
serializes these commands. Elsewhere the checks are point-in-time, and callers must
serialize concurrent lifecycle changes for the same AVD.

Installed-image detection accepts both the legacy semicolon-and-pipe table and
the Android CLI shim's slash-separated package IDs and whitespace columns.

Downloads do not automatically accept SDK licenses. Add `--accept-licenses` to
`download` or `create` only to authorize `sdkmanager --licenses` acceptance for
all outstanding SDK licenses. Otherwise licenses must already be accepted.

On macOS on Apple silicon, `start` waits up to 180 seconds in all for registration
and boot, and `stop` returns once the emulator is gone (`LEASE_NOT_GONE` if that
cannot be confirmed). Elsewhere `start` waits for registration (60 seconds) and then
boot (180 seconds), and `stop` only requests shutdown. The default `--mode cold`
disables snapshot loading; `--mode quick` loads the quickboot snapshot. Neither
disables snapshot saving.
It does not change guest developer settings.

`storage <name> --storage-size 24G` updates the configured `/data` capacity only.
It does not resize existing userdata, guarantee free space, or impose a host disk
quota. Use a fresh AVD when changing capacity. Dynamic qcow2 allocation and
snapshot-free storage are follow-on capabilities.

## Agent skill

[Create Android Emulator](.agents/skills/create-android-emulator/SKILL.md) guides an
agent through image/profile discovery, creation with practical development
storage (24G by default), boot verification and actual guest storage checks using
this package. Invoke it as `$create-android-emulator`.

The source lives in `.agents/skills/create-android-emulator/`, the repository
skill location supported by Codex. The same folder is included in the npm
archive; the release-only skill is excluded. Installing the npm package does
not automatically register its skill with an agent.

To use it in another project, copy the entire skill folder from
`node_modules/@androperator/emulator/.agents/skills/create-android-emulator/`
into that project's `.agents/skills/`. For a global npm installation, the source
is under `$(npm root -g)/@androperator/emulator/.agents/skills/`. For personal
Codex use across projects, copy it into `~/.agents/skills/` instead. Copies should
be refreshed when upgrading the library.

Each skill needs a `SKILL.md` with name/description frontmatter and instructions;
`agents/openai.yaml` supplies optional UI metadata. Repository skills work well
for checked-in workflows. Plugins provide an installation unit for broader skill
distribution and optional connectors. See the official
[skill discovery and distribution guidance](https://learn.chatgpt.com/docs/build-skills).

## Library

```js
import { getDefaultRuntimeConfig, createAvd, startEmulator, listConfiguredAvds } from '@androperator/emulator';
const config = getDefaultRuntimeConfig();
await createAvd(config, {
  name: 'My_AVD',
  systemImage: 'system-images;android-35;google_apis;arm64-v8a',
  deviceProfile: 'pixel_7',
  dataPartitionSize: '12G',
});
const { serial } = await startEmulator(config, { name: 'My_AVD', mode: 'cold', headless: true });
console.log(await listConfiguredAvds(config));
```

The root export includes inspection, running discovery, installation, creation,
storage configuration, guarded start and stop, deletion, the lease API, boot
waits, host-tool checks and process/runtime contracts. Every function that starts,
stops or changes an emulator or AVD is guarded by leases on macOS on Apple silicon
and runs unleased elsewhere; `startEmulator` accepts only allowlisted emulator
options. Device settings are written through `pinTarget` and `writeDeviceSetting`,
which refuse once the target changed hands or rebooted. Operation failures use
`{code, message, details?}`; filesystem and process errors may be native Errors.
`errorHint(error, prefix)` returns the CLI's guidance for one, naming your own command.
Inject a `ProcessRunner` for tests or an `adb` callback for consumer logging;
guarded operations then need `adbEndpoint`, the ADB server either one talks to.
The library contains no Androperator compatibility or provisioning policy.

Explicit runtime paths override defaults. CLI environment overrides are
`ADB_PATH`, `EMULATOR_PATH`, `SDKMANAGER_PATH`, `AVDMANAGER_PATH`. Discovery checks
`ANDROID_HOME`, `ANDROID_SDK_ROOT`, standard macOS/Linux SDK roots, then PATH.
AVDs use `ANDROID_AVD_HOME`, `ANDROID_USER_HOME/avd` or `~/.android/avd`; locator `.ini` entries with
`path` or `path.rel` can redirect each AVD's config. Other Android home conventions
are not supported. Export `ANDROID_AVD_HOME` consistently for those setups.

## Tests and releases

GitHub Actions builds, tests and checks a packed installation on Linux and macOS.
See [releasing](docs/releasing.md) for the first publication and subsequent releases.

Emulator leases rely on a native lock and launch helper,
[`native/lease-helper.c`](native/lease-helper.c), for macOS on Apple silicon only.
On such a Mac, run `npm run build:helper` before `npm test` to build it and its
real-process acceptance tests. `npm run release:pack -- --with-helper ARCHIVE` packs and checks
a candidate archive that includes the signed helper, and the macOS CI job uploads
that archive. A plain `npm pack` or `npm run release:pack` never includes the helper.
The lease behavior and machine interface are specified in
[lease states](docs/lease-states.md) and [lease protocol](docs/lease-protocol.md).

## Android Auto Desktop Head Unit

Android Auto uses Google's Desktop Head Unit (DHU), separately from Android
Automotive OS AVDs. Set `ANDROID_HOME` or `ANDROID_SDK_ROOT` to your SDK.

```sh
androperator-emulator dhu-status
androperator-emulator dhu-install
androperator-emulator dhu-start DEVICE_SERIAL
```

Installation downloads `extras;google;auto` using sdkmanager and makes the
installed binary executable. Accept SDK licenses separately. Nothing is
installed by status or launch. Keep the package's bundled libraries beside it.

On the selected device, install/update Android Auto, enable Android Auto developer
mode, select **Start head unit server**, enable **Add new cars to Android Auto**,
and unlock the screen. Accept first-connection prompts on the device. See
[Google's DHU guide](https://developer.android.com/training/cars/testing/dhu).

`dhu-start` refuses a phone that is on hold or leased; pass `--lease ID` when the lease
is yours. It runs until the head unit closes. Ctrl-C stops it. It uses an
automatically allocated ADB forwarding port and removes that forward on exit,
launch failure or interruption. Existing forwards are retained. The final JSON
envelope confirms process exit, not a successful Android Auto handshake. DHU
console input, USB accessory transport and custom vehicle configurations are
not exposed by this initial integration.

Library consumers can use `desktopHeadUnitStatus`, `installDesktopHeadUnit` and
`runDesktopHeadUnit(config, serial, abortSignal)`. Pass `sdkRoot` explicitly when
constructing a runtime configuration without SDK environment discovery.
