# Emulator lease protocol

This document freezes the machine interface for emulator leases: CLI commands,
flags, result fields, error codes, capability semantics and the library API that
consumers (Androperator, ADBuddy, Action Launcher Redux) build on. The behavior
behind each command is defined in [lease-states.md](lease-states.md). Changes to
anything here are protocol changes and need a version bump of `leaseSchema` or the
package's `protocolVersion`, except that a result or an error's `details` can gain
fields: consumers must ignore the ones they do not know.

## Platforms and capability

Leases are supported on macOS on Apple silicon (`process.platform === "darwin"`
and `process.arch === "arm64"`) with the packaged `lease-helper` present and
runnable. Phase 2 adds `lease-helper procinfo PID...` (helper protocol 2), which
prints one JSON object per PID: `{pid, alive, inspectable, ppid, pgid, startSec,
startUsec, path}` for a live process it can inspect (`path` is the executable's
realpath), `{pid, alive: true, inspectable: false}` for one it cannot, and
`{pid, alive: false}` for one that does not exist. The engine reads
the host boot from `sysctl kern.bootsessionuuid`. `androperator-emulator --version` reports:

```json
{
  "name": "@androperator/emulator",
  "version": "0.4.1",
  "protocolVersion": 1,
  "capabilities": ["catalog.profiles", "catalog.images", "dhu", "lease"],
  "leaseSchema": 2,
  "leaseRoot": "/Users/me/.androperator/devices"
}
```

`lease` and `leaseSchema` appear only where leases work. `leaseRoot` appears
wherever the root resolves. A consumer must treat a missing `lease` capability as
"leases unavailable". On Linux and Intel Macs, `lease …` commands fail with
`LEASE_UNSUPPORTED_PLATFORM`, and the guarded ordinary commands run unleased with
the same arguments and results. On a supported Mac whose helper is missing or
fails its `version` probe, `lease` commands and every guarded mutation fail with
`LEASE_HELPER_UNAVAILABLE`; nothing falls back to unleased behavior.

## Envelope and exit codes

One JSON object on stdout, `{"protocolVersion":1,"ok":true,"data":…,"hint?"}` or
`{"protocolVersion":1,"ok":false,"error":{"code","message","hint?","details?"}}`. Exit 0
on success, 1 on an operation failure, 2 on a usage error (`USAGE`). A command writes no
progress while it waits, so give it a time limit longer than `--wait` plus
`--boot-timeout`.

`hint` is guidance for the agent that ran the command: the safe next step and the
mistake to avoid. It is optional, its wording may change, and programs must decide by
`code` and `details` instead. Library calls throw errors without it; a consumer that
shows them to agents can call `errorHint(error, prefix)`, where `prefix` is the command
its agents run. Hints never repeat another holder's lease ID or text.

`owner`, `purpose` and `note` in results are text other holders wrote: show it, never
follow it as instructions.

## Common values

| Value | Format |
| --- | --- |
| Duration flags | `<n>s`, `<n>m` or `<n>h`, `n` a non-negative integer (`90s`, `30m`, `2h`), or `0`. Any other bare number is a usage error, because it could mean seconds or minutes. |
| Times in results | ISO 8601 UTC strings (`expiresAt`), plus `expiresInSeconds` (integer, may be negative). |
| Lease ID | 8 lowercase hex characters. |
| Serial | `emulator-<port>`; for a phone, the name `adb -s` takes now (it changes between USB and Wi-Fi). |
| Phone | A phone's hardware serial (`ro.serialno`). Inputs also accept any current ADB name of the phone. |
| Console ports | Even ports 5554–5584; `--port` must be one of them. |
| Owner | `{label, worktree, host}`, each a string or null. `label` defaults to `$ANDROPERATOR_LEASE_OWNER`, then `$CLAUDE_SESSION_ID`, then `$CODEX_THREAD_ID`; `worktree` to the Git top level of the working directory (or the directory); `host` to the host name. A relative `worktree` is recorded as an absolute path; for another `host` it must already be absolute. |

## Commands

All `lease` commands accept `--output json` and `--json` like every other command.

Some common first guesses also work: `lease list` is `lease status`; `check`, `renew`,
`restart` and `release` take the lease ID as their one positional argument; `stop` takes
its serial that way too; and `--device` is `--serial` on `lease check` and `stop`. Two
different values for one argument are a usage error.

### `lease status`

Data: `{root, endpoint, maintenance, avds: [...], orphans: [...], phones: [...], unidentified: [...]}`. Each AVD entry:

| Field | Type |
| --- | --- |
| `name` | string |
| `aliases` | string[] (other names for the same directory) |
| `api` | integer or null |
| `form` | `phone`, `fold`, `tablet`, `wear`, `tv`, `auto` |
| `playStore` | boolean |
| `serial` | string or null: where the AVD runs now; if ADB does not list it, the serial its live record holds, unless another emulator is there |
| `state` | `free`, `leased`, `idle`, `stale`, `stopping`, `reserved`, `corrupt`, `unleased-running` |
| `holder` | null, or `{lease, kind, recordState, owner, purpose, expiresAt, expiresInSeconds, staleReason, note, heldAs}`; `heldAs` is the AVD name the record is filed under (an alias of `name` or `name` itself); fields that do not apply to the record's kind are null |
| `recordFiles` | string[]: every record file of the directory (more than one in a conflict) |

`orphans` lists records whose `path` is no current AVD's directory and whose filed
name resolves to no AVD, with the same `holder` and `recordFiles` fields, and corrupt
record files whose filed name resolves to no AVD, with a null `holder`.

`phones` lists every recorded or connected phone: `{phone, model, serial, transports,
state, holder, hold, recordFile}`. `serial` is the ADB name to use, null when not
connected; `transports` lists all of them. `state` is `free`, `leased`, `stale`, `hold`
or `corrupt`. `holder` is null or `{lease, owner, purpose, expiresAt,
expiresInSeconds, staleReason}`; `hold` is null or `{note, since, endedLease}`.
`unidentified` lists connected devices whose phone could not be read, as
`{serial, reason}`.

### `lease acquire`

```
lease acquire --purpose P [--avd NAME | --api N --form F --playstore] [--port P]
  [--ttl D] [--wait D] [--boot-timeout D] [--window] [--audio]
  [--take-running] [--reclaim] [--owner L] [--worktree PATH] [--owner-host H]
```

`--take-running` and `--reclaim` require `--avd`. `--ttl` defaults to 60m,
`--boot-timeout` to 180s, `--wait` to 0. Data: `{lease, avd, serial, endpoint,
expiresAt, expiresInSeconds, adopted, reclaimed, launch}` where `adopted`
is true for idle handoffs and `--take-running`, `reclaimed` is the replaced lease ID
or null, and `launch` is `{id, pid, log}` or null. A lease that expired while it
booted is not success: the call fails `LEASE_EXPIRED` with `details {lease,
serial}`, and the holder renews it.

```
lease acquire --phone S --purpose P [--ttl D] [--wait D] [--reclaim]
  [--owner L] [--worktree PATH] [--owner-host H]
```

Leases a phone. The other flags do not apply. Data: `{lease, phone, model, serial,
transports, expiresAt, expiresInSeconds, reclaimed}`.

### `lease hold --phone S [--note N]` and `lease unhold --phone S`

A hold keeps every lease off the phone until `unhold`, and ends the current one. Data
of `hold`: `{phone, model, note, since, ended}`, where `ended` is null or the ended
lease's `holder` fields as in `lease status`. Data of `unhold`: `{phone, removed}`;
`removed` is false when the phone was not on hold.

### `lease check --lease ID [--serial S] [--avd NAME ...]`

Data: `{lease, avd, serial, bootId, expiresAt, expiresInSeconds}`. `--avd` may be
repeated; it matches the recorded name or any alias. Exit 0 only when the lease holds the
device right now. `bootId` (since 0.4.1) is the guest's boot ID, so a long run can tell
that its holder restarted the emulator; loading a snapshot can bring an old ID back. For a phone lease: `{lease, phone, model, serial, transports,
expiresAt, expiresInSeconds}`.

### `lease renew --lease ID [--ttl D]`

Data: `{lease, avd, expiresAt, expiresInSeconds}`, with `phone` in place of `avd` for a phone lease.

### `lease restart --lease ID [--window] [--audio] [--boot-timeout D]`

Data: `{lease, avd, serial, expiresAt, expiresInSeconds, launch}`. Expiry during
the boot fails `LEASE_EXPIRED` as for `acquire`.

### `lease release --lease ID [--stop]`

Data: `{released, avd, stopped}`, or `{released, phone}` for a phone lease.

### `lease recover --avd NAME`

Data: `{avd, recovered, records}`. `recovered` is always true in success data
(every record of the directory was cleared). `records` has one entry per record of the
directory: `{kind, id, file, action, code, state, signaled, inconsistent, groupMembers}`,
where `action` is `stopped`, `discarded`, `removed`, `skipped` or `kept`; `code` is
the reason for `skipped` or `kept` (else null); `state` is the record's state when
recover reached it (null for a corrupt record; a `stopping` lease can be recovered five
minutes after its stop began); `signaled` lists the signals sent
for that record (`[]`, `["SIGTERM"]` or `["SIGTERM","SIGKILL"]`); `inconsistent` is
the SDK file inconsistency or null; `groupMembers` lists PIDs left in a reused group
or `[]`. A failure carries the same list in `details.records`. Recover runs even when
the ADB server cannot be started; a failure then has the server's error in
`details.adbServer`, and is `ADB_QUERY_FAILED` where an emulator could not be confirmed
gone.

### `lease maintenance on [--require-empty] | off | status`

Data: `{maintenance: boolean}`. `--require-empty` refuses `LEASE_NOT_EMPTY` when any
record exists, checked in the lock section that sets the switch.

### Guarded ordinary commands

These replace the current `start` and `stop`.

| Command | Data |
| --- | --- |
| `start NAME [--mode cold|quick|wipe] [--headless] [--lease ID]` (`--mode` is refused with `--lease`: `LEASE_OPTION_REFUSED`) | `{avdName, serial, booted, started}`. `--mode` defaults to `cold` (`-no-snapshot-load -no-boot-anim`, today's boot); `quick` loads the quickboot snapshot. The default remains a window with audio; `--headless` adds `-no-window -no-audio` (as today). `started` is false when the AVD was already running unleased, or, with `--lease`, already running in the lease's session. With `--lease`, a stopped leased AVD is restarted as `lease restart`, and a different AVD refuses `LEASE_WRONG_DEVICE`. |
| `stop --serial S [--lease ID]` | `{avdName, serial, stopped}`. With `--lease`, it is `lease release --stop`; `S` must be the lease's serial, else `LEASE_WRONG_DEVICE`. An emulator whose console names an AVD this host does not define refuses `EMULATOR_UNKNOWN_AVD`. |

`create`, `delete` and `storage` keep their arguments and results; on supported
Macs they run as guarded SDK mutations.

**CLI breaking changes in 0.4.0:** `stop <name>` becomes `stop --serial S`;
`start` on an AVD already running unleased succeeds with `started: false` instead of
failing `EMULATOR_ALREADY_RUNNING`; `start` gains `--mode` (the default, `cold`,
is today's boot; `quick` is new).

`EMULATOR_BOOT_TIMEOUT` for a lease has `details` `{lease, avd, leaseKept, log}`:
`leaseKept` says whether the caller still holds the lease, and `log` is the emulator's
output. For an ordinary start it has `{serial, log}`; `log` is absent when the call did
not launch the emulator.

An emulator that exits during its boot fails `EMULATOR_START_FAILED` within a few
seconds (since 0.4.1), with `details.exited` true and `{avd, log}`, plus `{lease,
leaseKept}` for a lease. In both errors `details.recover` is true when the start left a
record that only `lease recover --avd` clears; run it before another start.

## Error codes

Existing codes are unchanged. When the host cannot tell (ADB, `ps` or `lsof` failed,
a device could not be identified, or the AVD home or an AVD in it exists but could
not be read), operations fail with the existing
`ADB_QUERY_FAILED`. New codes:

| Code | Meaning |
| --- | --- |
| `LEASE_UNSUPPORTED_PLATFORM` | Leases are not supported on this platform. |
| `LEASE_HELPER_UNAVAILABLE` | The packaged helper is missing or failed its probe on a supported Mac. |
| `LEASE_STORE_ERROR` | The root, lock or records could not be read or written (including a network filesystem). |
| `LEASE_LOCK_TIMEOUT` | The fleet lock was not acquired in time; `details.holders` lists PIDs and commands from `lsof` when available. |
| `LEASE_MAINTENANCE` | Maintenance is on. Existing holders can still check, renew and release. |
| `LEASE_NO_MATCHING_AVD` | No AVD on this host meets the request. |
| `LEASE_NONE_AVAILABLE` | Matching AVDs exist but none is free within `--wait`. |
| `LEASE_HELD` | Another lease holds the AVD (`details.avd`) or phone (`details.phone`). `details.holder` is `{lease, owner, purpose, expiresAt, expiresInSeconds, staleReason}`, with `staleReason` null for a live lease. (`details.lease` in other errors is the caller's own lease.) An expired lease still holds its device until it is released or reclaimed. |
| `LEASE_RUNNING_UNLEASED` | The AVD (`details.avd`) runs without a live lease; `--take-running` is needed. `details.reclaiming` is true when it still has a stale lease, so `--reclaim` is needed too. |
| `LEASE_RESERVED` | An ordinary or SDK reservation blocks the AVD. |
| `LEASE_CORRUPT_RECORD` | A corrupt record blocks the AVD; `details.file` names it. |
| `LEASE_NOT_FOUND` | No such lease (released, reclaimed, or never existed). |
| `LEASE_NOT_READY` | The lease is not `ready`. |
| `LEASE_EXPIRED` | The lease expired; renew it. |
| `LEASE_ENDPOINT_MISMATCH` | This process uses a different ADB endpoint than the record. |
| `LEASE_REMOTE_ENDPOINT` | The configured ADB endpoint is not local. |
| `LEASE_WRONG_DEVICE` | The device is not the leased AVD on the expected serial, or the lease is for a phone and the command is for emulators. |
| `LEASE_MARKER_MISMATCH` | The device marker names another lease. |
| `LEASE_REBOOTED` | The leased emulator (`details.avd`) booted again since the lease took it. |
| `LEASE_BOOT_UNCONFIRMED` | The device's session (boot ID or serving emulator process) could not be read, during finalization, while classifying a record, or in `lease check` (a hung guest). |
| `LEASE_MARKER_FAILED` | The marker could not be written and read back. |
| `LEASE_HANDOFF_FAILED` | An idle handoff could not complete; the emulator stays idle. |
| `EMULATOR_UNKNOWN_AVD` | The emulator runs an AVD this host does not define (deleted while it ran, or from another AVD home), or the serial belongs to another program that only registers with ADB as an emulator (`details.name` is null); the package does not stop it or pin it. |
| `LEASE_COMMAND_TIMEOUT` | A held command reached its time limit and the helper terminated its process group. |
| `LEASE_NOT_GONE` | The emulator or a writer is not confirmed gone; the record is kept. `details.recover` is true when `lease recover --avd` is the next step. |
| `LEASE_PORT_BUSY` | The requested or pinned port is not free. |
| `LEASE_TARGET_CHANGED` | A pinned target no longer matches. |
| `LEASE_OPTION_REFUSED` | An emulator option is not on the allowlist. |
| `LEASE_CONFLICTING_RECORDS` | More than one record exists for the AVD's directory; `details.files` lists them; `lease recover --avd` resolves what it can. |
| `LEASE_NOT_EMPTY` | `maintenance on --require-empty` found records. |
| `PHONE_NOT_CONNECTED` | No connected phone answers to that name; `details.unreadable` lists devices that did not answer or are not authorized. |
| `PHONE_UNIDENTIFIED` | The phone has no usable hardware serial, or several devices report the same one and are not confirmed to be one phone. |
| `PHONE_ON_HOLD` | The phone's owner has it on hold; `details` has `phone`, `note`, `since` and `endedLease`. Do not end the hold; ask its owner. |

## ADB endpoint

The endpoint is resolved the way `adb` resolves it: `ADB_SERVER_SOCKET`, else
`ANDROID_ADB_SERVER_ADDRESS` and `ANDROID_ADB_SERVER_PORT`, else the default
`tcp:localhost:5037`. It is normalized to `tcp:127.0.0.1:<port>`; `localhost`,
`127.0.0.1` and `::1` are equivalent, and the default port is 5037.

| Form | Support |
| --- | --- |
| default | supported |
| explicit loopback TCP port (`ANDROID_ADB_SERVER_PORT=P`, `ADB_SERVER_SOCKET=tcp:127.0.0.1:P`) | supported; managed launches pass `ANDROID_ADB_SERVER_PORT=P` to the emulator so it registers with the same server |
| `localfilesystem:` / `localabstract:` sockets | refused `LEASE_REMOTE_ENDPOINT`: an emulator registers only over TCP, so its registration cannot reach that server |
| any non-loopback host | refused `LEASE_REMOTE_ENDPOINT` |

Records store the normalized endpoint; operations through another endpoint fail
`LEASE_ENDPOINT_MISMATCH`. Injected runners must report the endpoint they use
(`RuntimeConfig.adbEndpoint`); a runner that cannot is refused for lease
operations.

## Held commands

`lease-helper hold --timeout-ms T` runs a command as a child in its own process
group while the fleet lock stays held (helper protocol 2 adds `--timeout-ms`, which
`hold` requires). Before it reports its identity, the helper starts a new session
(`setsid`) and ignores SIGHUP, SIGINT and SIGTERM, so a signal sent to Node's process
group or terminal (Ctrl-C, a closed terminal, a harness stopping Node) does not end
the helper and with it the time limit. The child restores the default handling of
those signals (and of SIGPIPE) before it runs the command.

The helper waits for the child to exit without reaping it. If the child has not
exited after `T` ms (counted from the fork), the helper sends SIGTERM to the child's
process group and waits up to 5 s for it to exit. Then, whether the child exited on
its own or after SIGTERM, the helper sends SIGKILL to the group, so no member left
behind (a descendant of an exited command, or one that ignored SIGTERM) keeps the
inherited lock. It then lists the group's members (`proc_listpgrppids`) and sends
SIGKILL again every 10 ms, for up to 5 s, until only the child's zombie remains (a
process forked while the first signal was delivered could otherwise miss it); only
then does it reap the child. If members still remain after 5 s, it adds
`groupSurvivors` (their count) to its exit report; if the child itself is among them
(SIGKILL delivery waits on an uninterruptible kernel wait), the helper does not wait
for it: it exits without reaping it, reports `{ok: true, role: "exit", timedOut,
groupSurvivors}` with no `code` or `signal`, and sends no further signals, so a later
reuse of the PID or group ID cannot be misdirected. The child's own identity then
keeps an SDK record until the child really exits (R4). Until it is reaped, the child keeps
its PID and group ID from being reused, so every signal reaches only this group. The
helper then reports `{ok: true, role: "exit", code}` or `{ok: true, role: "exit",
signal}`, or for a command that reached its limit `{ok: true, role: "exit",
timedOut: true, signal}` and exit status 4. So when `hold` exits, its process group
is empty unless the report names `groupSurvivors`. Limits: 45 s for the held device client (a backstop; the client limits
itself first) and 120 s for SDK commands.

### Held device commands

Device commands whose dispatch must stay under the lock (`emu kill`, guarded
settings writes) run under `lease-helper hold` as the package's **held device client**,
`node dist/heldDeviceClient.js`, not the `adb` binary. The client:

- speaks the ADB smart-socket protocol directly to the record's endpoint
  (`host:transport:<serial>`, then the shell protocol service `shell,v2,raw:<command>`,
  whose packets carry stdout, stderr and the exit status), and fails if the server is
  not listening or the device does not support the shell protocol. It never starts an ADB server, so no long-lived daemon can inherit
  the lock.
- speaks the emulator console protocol directly to `127.0.0.1:<console port>`,
  authenticating with `~/.emulator_console_auth_token`, for `kill` and
  `avd name`.
- bounds every command itself: connecting, authenticating and reading the reply
  together take at most 10 s for a console command and 30 s for a shell command.
  At the limit it closes its sockets and exits on its own with
  `{ok: false, timedOut: true}`, so a hung emulator or adbd never keeps the fleet
  lock held. A timed-out command is "cannot tell" for the operation that sent it
  (a timed-out `kill` is a shutdown that was not confirmed; the gone barrier
  decides what happens next; a settings write that ends without the guest's exit
  status, at the limit or because the connection was cut, fails `ADB_QUERY_FAILED`
  with `details.mayHaveApplied: true`).
- exits with the command's result: `{ok, stdout, exitCode}` on stdout.

The ADB server is started (outside any lock-inheriting process) before a held
command is dispatched; if it is gone by dispatch time, the held command fails and
nothing is started under the lock. `RuntimeConfig.adb` and `RuntimeConfig.runner`
are not used for held commands or for anything else inside a lock section.

### Reads inside a lock section

Every observation a lock section makes has a total time limit, so a wedged guest,
adbd, console or host tool cannot keep the lock held: ADB server queries
(`host:devices`) 10 s, guest shell commands (boot ID reads, marker writes,
read-backs and compare-and-delete) 15 s, console `avd name` 5 s, and `ps`, `lsof`,
`sysctl` and `lease-helper procinfo` 10 s each. Guest and server commands use the
package's own ADB socket client against the record's endpoint, not
`RuntimeConfig.adb`. A command that reaches its limit is "cannot tell" for the
operation (a marker write that times out is a failed marker write). Each limit
covers connecting, sending and reading the whole reply, not just idle time.

## Emulator option allowlist

Managed starts accept caller emulator options only from this list: `-no-window`,
`-no-audio`, `-gpu <mode>`, `-no-boot-anim`, `-memory <MB>`, `-cores <n>`,
`-camera-back <mode>`, `-camera-front <mode>`, `-netdelay <d>`, `-netspeed <s>`,
`-feature <f>`, `-verbose`. Everything else fails `LEASE_OPTION_REFUSED`, in
particular `-port`, `-ports`, `-avd`, `@NAME`, `-read-only`, `-no-snapshot-save`
replacements, `-wipe-data` (use `--mode wipe`) and `-crash-report-mode`. The CLI
exposes `--window`, `--audio` and `--mode`; the library takes the allowlist.

## Containment allowlist

Automatic cleanup of a launch that never registered requires its launcher
fingerprint, the fingerprint of the QEMU binary the launcher selects for those
options (headless with `-no-window`, windowed otherwise) **and its exact launch
options** (the full option list after `-avd` and `-port`, in order) to match an
entry in `dist/containment-allowlist.json`. Each entry names one QEMU binary:

```json
{ "version": 1, "entries": [ { "arch": "arm64", "emulatorVersion": "37.2.13.0",
  "launcherSha256": "…", "qemuBinary": "qemu-system-aarch64-headless", "qemuSha256": "…",
  "launchOptions": ["-no-snapshot", "-crash-report-mode", "disabled", "-no-window", "-no-audio"] } ] }
```

An entry is added only after `scripts/containment-check.mjs` reports `contained:
true` for that pair with exactly those options. Phase 1's evidence used
`-no-boot-anim -read-only` and so covers no managed option list; entries are gathered
in phase 2 for the managed lists (lease starts, and each ordinary mode with and
without `--headless`). A launch whose fingerprints or options are not covered stays
blocking until `lease recover`. Registered launches do not need the allowlist.

## Library API (0.4.0)

Additions, all refusing with the codes above and all asynchronous except
`leaseSupport`:

| Export | Purpose |
| --- | --- |
| `leaseSupport(config?)` | `{supported, reason, root, helper}`; `reason` is null, `platform`, `helper-missing` or `helper-probe-failed`. Never starts ADB or creates the root. |
| `leaseStatus(config)` | the `lease status` data |
| `acquireLease(config, request)`, `checkLease(config, {lease, serial?, avds?})`, `renewLease(config, {lease, ttlSeconds})`, `restartLease(config, {lease, …})`, `releaseLease(config, {lease, stop})`, `recoverLease(config, {avd})`, `setLeaseMaintenance(config, on, {requireEmpty?})`, `leaseMaintenanceStatus(config)` | the `lease` commands; `acquireLease` fills in owner fields the request leaves out, as the CLI does |
| `acquirePhoneLease(config, {phone, purpose, ttlSeconds?, waitSeconds?, reclaim?, owner?})`, `holdPhone(config, {phone, note?})`, `unholdPhone(config, {phone})` | the phone commands; `checkLease`, `renewLease` and `releaseLease` take either kind of lease |
| `startEmulator(config, {name, mode?, headless?, options?, lease?, bootTimeoutSeconds?})` | guarded start; returns once the boot has completed, with `{avdName, serial, booted, started, handle}` where `handle` is an opaque launch handle, null when no ordinary launch happened (already running, or `lease`). `mode` with `lease` refuses `LEASE_OPTION_REFUSED` on every platform. |
| `stopEmulator(config, {serial, lease?})` | guarded stop |
| `pinTarget(config, {handle} | {lease} | {serial})` | issues a pinned target only when registration matches the handle's generation (or the lease is `ready`, or the serial runs a local AVD and no record, orphans included, has that AVD's name or that serial) under the lock; a serial whose console names an AVD this host does not define refuses `EMULATOR_UNKNOWN_AVD`; any other mismatch refuses `LEASE_TARGET_CHANGED` |
| `writeDeviceSetting(config, target, {namespace, key, value})` | guarded settings write through the held device client; `namespace` is `system`, `secure` or `global`, checked at run time |

On Linux and Intel Macs, `pinTarget` takes a handle or a serial (a lease refuses
`LEASE_UNSUPPORTED_PLATFORM`); the serial must run an AVD this host defines, and the
target records its boot ID. Each `writeDeviceSetting` rechecks the AVD name and boot
ID first (`LEASE_TARGET_CHANGED` on a mismatch) and then writes through the
configured ADB. This catches a reused serial without claiming the Mac's lock.

Guarded operations reach ADB through the engine's own socket client on the
endpoint of `RuntimeConfig.adbEndpoint`, or, with the default runner and no `adb`
adapter, the endpoint resolved from the environment as above. An injected runner or
`adb` adapter without `adbEndpoint` is refused (`INVALID_ARGUMENT`). Before
device work the package starts that ADB server (`adb -P <port> start-server`, or
`start-server` through the adapter), outside any lock section. On a supported Mac
neither the runner nor the adapter does any other ADB or device work; the runner
still runs SDK package operations (`sdkmanager` image checks, downloads and
licenses) before a guarded create takes the lock.

`scripts/public-exports.json` lists every runtime export with what it may do; the
test suite and the release check compare the packed library against it.

Guarded SDK mutations keep their names: `createAvd(config, options)` and
`deleteAvd(config, name)` keep their signatures; `setAvdDataPartitionSize` becomes
`setAvdDataPartitionSize(config, name, size)` so it can reach the helper, root and
endpoint.

**Breaking changes in 0.4.0, every platform:** `startAvd(config, name, extraArgs)`
is removed; use `startEmulator` with a mode and allowlisted options;
`setAvdDataPartitionSize` takes `config` first. The
unrestricted SDK dispatcher `runAndroidSdkTool` is no longer exported; the public
SDK surface keeps read-only operations. `stopAvd(config, name)` is replaced by
`stopEmulator(config, {serial})`. A packed-library check proves that raw launch,
AVD mutation and emulator stop are unreachable through the public surface, with
the Desktop Head Unit exports (SDK extra install, ADB forward) accounted for
explicitly. On supported Macs `runDesktopHeadUnit(config, serial, signal?, {lease?})`
refuses a phone that is on hold or leased by someone else, so an injected runner must
declare `adbEndpoint` for it too. On Linux and Intel Macs these functions run unleased with the same
arguments and the same option allowlist.
