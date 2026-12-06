# Emulator lease states

This is the authoritative state transition table for emulator leases in
`@androperator/emulator`. It is written from the Python reference implementation,
`validation/emulators/emulator_lease.py` in Action Launcher Redux (as merged in
ActionLauncher/Redux#1416), and records every deliberate deviation from it. The
engine and its tests follow this document; [lease-protocol.md](lease-protocol.md)
defines the commands, results and error codes that expose it.

Leases are cooperative. They coordinate every tool that uses this package, on one
host, for one account. They cannot stop a process that ignores them. Leases are
supported on macOS on Apple silicon only. Elsewhere (Linux, Intel Macs) the package
keeps today's unleased behavior, and `lease` commands fail with `LEASE_UNSUPPORTED_PLATFORM`.

## Terms

| Term | Meaning |
| --- | --- |
| Root | `~/.androperator/emulators/`, resolved from the account's home directory (`getpwuid`), never from the environment. It holds `fleet.lock`, `leases/`, `logs/` and, when on, `maintenance`. Directories are mode 0700, files 0600. Tests inject a root only through the library's test fixture API. Network filesystems are refused. |
| Fleet lock | An exclusive `flock` on `fleet.lock`, taken through `lease-helper lock`. Every read that justifies a mutation, and the mutation itself, happen in one lock section. |
| AVD directory | The realpath of an AVD's content directory. Names that resolve to one directory are **aliases**; they share one emulator and one record. |
| Record | `leases/<avd>.json`, at most one per AVD name. Records are keyed by the name they were written under, and matched to AVDs by directory. |
| Lease ID | 8 lowercase hex characters. Idle records use `idle-` plus 8 hex, reservations `res-` plus 8 hex. |
| Launch generation | The `launch.id` of the record's current launch (8 hex). A new launch of the same lease gets a new generation. |
| Boot ID | `/proc/sys/kernel/random/boot_id` read from the guest. It changes on every guest boot. |
| Marker | `/data/local/tmp/androperator-lease` on the guest, holding the lease ID. Written with read-back, removed with an on-device compare-and-delete. |
| Endpoint | The ADB server a record's device actions go through, normalized (see [lease-protocol.md](lease-protocol.md#adb-endpoint)). Every device action for a record must use the record's endpoint. |
| Held command | A command run under `lease-helper hold`, so the fleet lock stays held until it and its descendants exit, even if Node dies. |
| Confirmed gone | See [the gone barrier](#the-gone-barrier). |

## Records

Every record has `schema: 2`, `kind`, `id`, `avd`, `path` (AVD directory),
`state`, `endpoint`, `serial`, `port`, `note` and `updatedAt`. Kinds and their
states:

| Kind | States | Created by | Extra fields |
| --- | --- | --- | --- |
| `lease` | `booting`, `ready`, `stopping`, `failed` | `lease acquire` | `owner {label, worktree, host}`, `purpose`, `acquiredAt`, `expiresAt`, `pinned`, `bootId`, `stoppingSince`, `launch` (null for adopted boots) |
| `idle` | `idle` | `lease release` of a running, confirmed boot | `bootId` (required), `releasedBy`; never a `launch` |
| `ordinary` | `booting`, `stopping`, `failed` | guarded ordinary start (`booting`) or stop (`stopping`) | `launch` (start only), `stoppingSince` (stop only) |
| `sdk` | `writing` | a guarded SDK mutation | `operation` (`create`, `replace`, `delete`, `storage`), `name`, `helper` and `child` identities, `pgid` |

`launch`, when present, is `{id, mode, pid, pgid, startSec, startUsec, hostBootSec,
launcher {path, sha256}, qemu {path, sha256} | null, args, log, phase}`, where
`phase` is `intent` (written before the helper starts), `identified` (helper
identity persisted, permission not yet granted), `granted`, `exec-failed` or
`possibly-launched` (exec-error pipe closed without a report). `pid` and identity
fields are null in `intent`.

Validation is strict. A record that does not parse, has unknown or missing fields,
an invalid kind/state pair, a `ready` or `idle` state without a boot ID, a
non-finite time, or names a different AVD than its file is **corrupt**. A corrupt
record blocks its file's AVD name and that name's directory for every operation
except `lease status` and `lease recover --avd`.

Records are written atomically (temporary file in `leases/`, `fsync`, `rename`).
When a record replaces one filed under an alias, the successor is written before
the alias record is removed, so an interruption leaves an extra record, never none.
An unreadable `leases/` directory is an error, never an empty fleet.

## Invariants

1. Every mutation re-reads the record under the lock and compares the lease ID
   **and** the launch generation it is acting for. A mismatch refuses the action and
   leaves the newer record and its emulator alone.
2. Work that drops the lock (waiting for registration or boot) rechecks the
   generation when it takes the lock again.
3. `ready` is written only from `booting`, only after the boot ID is read, the
   marker is written and read back, and the boot ID is read again and matches.
4. `stopping` is written before any shutdown is dispatched. A `stopping` record is
   never adopted and never handed off. It is removed only after the gone barrier.
5. Nothing boots an AVD while any process runs it under any alias, or while any
   record other than a removable `idle` record exists for its directory.
6. A port is reserved by every non-idle record (`port`, and the port of `serial`),
   except records being reclaimed in the same lock section, and by every emulator
   serial ADB lists.
7. The package sends **no automatic host signals**. Signals are sent only by
   `lease recover`, after re-verifying the recorded process identity.
8. Each device action goes through the record's endpoint. Remote endpoints are
   refused everywhere.
9. When `maintenance` exists in the root, every lease operation and guarded
   mutation refuses with `LEASE_MAINTENANCE`, except `lease status`,
   `lease maintenance` and `lease recover`.

## The gone barrier

An AVD is **confirmed gone** for a record only when all of these hold, in one lock
section:

1. ADB, through the record's endpoint, lists no emulator whose `emu avd name`
   resolves to the record's directory (any alias). An unidentifiable listed
   emulator, or ADB failure, means "not gone".
2. `ps` lists no process whose arguments contain `-avd NAME` or `@NAME` for any
   alias of the directory. `ps` failure means "not gone".
3. When the record has a launch identity in phase `identified` or later: no
   process remains in the recorded process group, and the recorded PID does not
   exist with the recorded start time. When the launch never reached
   `identified`, the helper never exec'd anything, and this item passes.
4. When the record's launch never registered with ADB (no serial was ever seen for
   its generation): the launch's launcher and QEMU fingerprints are on the
   containment allowlist **and** both binaries still hash to the persisted values.
   Otherwise an unregistered launch is never confirmed gone automatically; it stays
   blocking for `lease recover`.

A record whose boot predates the host's current boot (`launch.hostBootSec` older
than `kern.boottime`) skips item 3, because its identities are void after a host
reboot. Items 1 and 2 still apply.

Probe failures never count as evidence of absence.

## Derived conditions

- **Stale reason** (`lease` records only; never frees anything by itself):
  `failed` → "failed"; `stopping` for more than five minutes → "stuck stopping",
  still removable only through the gone barrier; expired → "expired"; owner host is
  this host and the owner worktree no longer exists → "owner worktree deleted".
  Idle, ordinary, sdk and corrupt records have no stale reason.
- **Device state** of a `lease` record: `gone` if ADB shows nothing for its
  directory; `other` if it runs on a different serial, or the record has no boot ID,
  or the boot ID differs; `ours` if the recorded serial runs the recorded boot ID. A
  boot-ID read failure is an error (record kept), except for a `stopping` record,
  which is treated as `other` and finished through the gone barrier.
- **Registered** for a launch: ADB lists the expected serial and `emu avd name`
  resolves to the record's directory. Only registration of the expected serial
  counts; the console port alone does not.

## Operations

"Refuse" means the operation fails with the named error and changes nothing.
"Gone barrier" means the operation waits (bounded) for confirmed gone and, on
timeout, keeps the record and fails. Every row assumes the lock is held, the
maintenance switch is off and the endpoint is local, unless stated.

### `lease acquire`

Candidates are AVDs matching `--avd` exactly, or `--api`/`--form`/`--playstore`
(special forms `wear`, `tv`, `auto` only when asked). For each candidate directory:

| Record on the directory | Emulator | Result |
| --- | --- | --- |
| none | not running, no process runs it | **Boot**: allocate a port (or `--port`), write `lease/booting` with launch intent, launch through the helper, wait for registration and boot unlocked, then finalize. |
| none | running (ADB lists it) | Without `--avd`: skip. With `--avd` and no `--take-running`: refuse `LEASE_RUNNING_UNLEASED`. With `--take-running`: **adopt**: write `lease/booting` with no launch, then finalize against the running boot. With `--port`, the running serial must match. |
| none | not listed but a process runs it | skip (not stopped). |
| `idle` | the same serial runs the recorded boot ID, through the record's endpoint | **Idle handoff**: write `lease/booting` with the idle record's boot ID and serial, no launch; finalize expecting that boot. On failure, write a fresh `idle` record for the same boot (handoff restores idle) and fail `LEASE_HANDOFF_FAILED`. |
| `idle` | endpoint differs | skip; with `--avd`, refuse `LEASE_ENDPOINT_MISMATCH`. *Deviation: Python did not check the endpoint here.* |
| `idle` | not the recorded boot (stopped, rebooted, or another serial) | treat as no record: the stopped case boots (removing the idle record after the new record is written); a running different boot is `unleased running`. |
| `lease`, live (no stale reason) | any | skip; with `--avd`, refuse `LEASE_HELD`. |
| `lease`, stale, without `--reclaim` | any | skip; with `--avd`, refuse `LEASE_HELD` naming the stale reason. |
| `lease`, stale, `--reclaim` (needs `--avd`) | not running | Endpoint must match (`LEASE_ENDPOINT_MISMATCH`). Gone barrier required (refuse `LEASE_NOT_GONE` if not confirmed). Then boot as above, writing the successor before removing the old record; `note` records the reclaimed ID. |
| `lease`, stale, `--reclaim --take-running` | running, record not `stopping` | Endpoint must match. Adopt the running boot without the gone barrier. |
| `lease`, stale, `--reclaim` without `--take-running` | running | refuse `LEASE_RUNNING_UNLEASED` (as Python: running under a stale lease needs `--take-running`). |
| `lease/stopping` (any age), `--reclaim` | any | gone barrier required; a running emulator is never adopted. |
| `ordinary/booting` | any | Reconcile first: if the launch registered (start finished elsewhere), the record is stale bookkeeping and is removed, and the AVD is `unleased running`. Otherwise skip; with `--avd` refuse `LEASE_RESERVED`. |
| `ordinary/stopping` | any | Reconcile: if confirmed gone, remove the record and continue as "none, not running". Otherwise skip / `LEASE_RESERVED`. |
| `ordinary/failed`, `sdk/writing` | any | skip / `LEASE_RESERVED` (`lease recover --avd` clears them). An `sdk` record whose lock section ended (we hold the lock, so no writer inherits it) and whose process group is empty is reconciled and removed. |
| corrupt | any | skip / `LEASE_CORRUPT_RECORD`. |

`--wait D` retries every 10 seconds until a candidate is free or `D` passes, then
fails `LEASE_NONE_AVAILABLE`. Without a candidate AVD at all, fail
`LEASE_NO_MATCHING_AVD` (the package never creates AVDs for a lease).

**Launch** (any managed start, leased or ordinary): in one lock section, write the
record with `launch.phase = intent`, the allocated port and the fingerprints of the
launcher and its QEMU; run `lease-helper launch` with the fleet lock descriptor;
persist the reported identity (`identified`); grant; record `exec-failed` (and
remove a lease/ordinary record created by this operation, freeing the port) or
`granted`. EOF on the exec-error pipe without a report records
`possibly-launched`, and the record is kept until registration or the gone
barrier. Managed launches always pass `-no-snapshot` and `-crash-report-mode
disabled` (the containment check showed `crashpad_handler` leaving the process
group otherwise), plus `-no-window`/`-no-audio` unless asked, plus allowlisted
caller options.

**Boot wait** (unlocked): poll every 3 seconds for registration of the expected
serial and `sys.boot_completed=1`, up to the boot timeout (default 180 s).

**Finalize** (locked): require the same lease ID and generation and state
`booting` (a `stopping` or `failed` record is never revived). Read the boot ID on
the expected serial; write and read back the marker; read the boot ID again
(*deviation: Python read it only before the marker*). Any mismatch or failure marks
the lease `failed` (`LEASE_BOOT_UNCONFIRMED`, `LEASE_MARKER_FAILED`), or for an idle
handoff restores `idle`. Otherwise set `ready` with the boot ID. If the lease
expired while booting, it stays `ready` and renewable; the result says so
(`expired: true`).

**Boot timeout**: lock, require the same generation. If the launch registered and
`emu avd name` on the expected serial resolves to the directory, mark `stopping`
and run `emu kill` as a held command, then the gone barrier; a fresh lease is then
removed, a restarted lease marked `failed`. If it never registered, mark `failed`
and keep the record (no host signals); the error names `lease recover --avd`.
*Deviation: Python sent SIGTERM to its own launch.*

### `lease check --lease ID [--serial S] [--avd NAME ...]`

Refuses unless all hold, checked in this order: the record exists (`LEASE_NOT_FOUND`);
endpoint matches; state `ready` (`LEASE_NOT_READY`); `--avd` names the recorded
AVD or any alias of its directory (`LEASE_WRONG_DEVICE`); ADB shows the directory
running on the recorded serial, equal to `--serial` when given
(`LEASE_WRONG_DEVICE`); the marker equals the lease ID (`LEASE_MARKER_MISMATCH`);
the boot ID, read after the marker, equals the record's (`LEASE_REBOOTED`); and,
sampled after the last device read, the lease has not expired (`LEASE_EXPIRED`).
Returns `{lease, avd, serial, expiresAt}`. *Deviation: `--serial` became optional
and `--avd` was added.*

### `lease renew --lease ID [--ttl D]`

Time is sampled inside the lock. Allowed for a `lease` record in any state,
including expired, until another task reclaims it. Sets `expiresAt = now + ttl`.
Idle, reservation and corrupt records: `LEASE_NOT_FOUND`.

### `lease restart --lease ID`

| Record | Device state | Result |
| --- | --- | --- |
| expired | any | refuse `LEASE_EXPIRED` |
| endpoint mismatch | any | refuse `LEASE_ENDPOINT_MISMATCH` |
| `ready` | `ours` | clear the marker, mark `stopping`, held `emu kill`, gone barrier (timeout keeps `stopping`, `LEASE_NOT_GONE`). |
| `stopping` | any | finish through the gone barrier. |
| `booting`/`failed` with a launch | registered on the recorded serial | mark `stopping`, held `emu kill`, gone barrier. |
| `booting`/`failed` with a launch | gone barrier passes | continue. |
| `booting`/`failed` with a launch | otherwise | refuse `LEASE_NOT_GONE` (no host signals; `lease recover --avd`). |
| any | `other` (a replacement boot) | refuse `LEASE_WRONG_DEVICE`, leaving it alone. |

Then the port: keep the recorded port if available; a pinned lease fails
`LEASE_PORT_BUSY` (stopped, lease kept) rather than move; otherwise allocate.
Reset to `booting` with a new launch generation (`bootId`, `stoppingSince`, `note`
cleared), launch, wait and finalize as for acquire. A failed relaunch marks the
lease `failed` and keeps it.

### `lease release --lease ID [--stop]`

| Record | Device state | Result |
| --- | --- | --- |
| endpoint mismatch | any | refuse `LEASE_ENDPOINT_MISMATCH` |
| `ready` | `ours`, no `--stop` | clear the marker; replace the record with `idle` for this boot. |
| `ready` | `ours`, `--stop` | clear the marker, mark `stopping`, held `emu kill`, gone barrier; then delete. If it does not stop, keep the lease as `stopping` and fail `LEASE_NOT_GONE` (*`--stop` keeps the lease when the emulator does not stop*). |
| `stopping` | any | `--stop` is implied: gone barrier, then delete. |
| `booting`/`failed` with a launch | registered | mark `stopping`, held `emu kill`, gone barrier, delete. |
| `booting`/`failed` with a launch | gone barrier passes | delete. |
| `booting`/`failed` with a launch | otherwise | keep as `failed`, fail `LEASE_NOT_GONE` naming `lease recover --avd`. |
| any | `other` (boot or serial changed) | discard ownership: delete the record, leave that boot alone (no marker clear, no stop). Result `stopped: false`. |
| any | `gone` | delete. |

ADB failures abort the release and keep the lease. Result `{released, avd, stopped}`.

### `lease recover --avd NAME`

The explicit operator command for records that cannot clear themselves. It finds
the record for the directory of `NAME` (any alias), including corrupt ones.

| Record | Result |
| --- | --- |
| none | refuse `LEASE_NOT_FOUND`. |
| corrupt | refuse `LEASE_CORRUPT_RECORD` with the file path; the operator inspects and deletes it. |
| `idle` | if confirmed gone, delete; else refuse `LEASE_NOT_GONE` (the idle boot is in use or running; acquire it instead). |
| `sdk/writing` | holding the lock proves no inheritor of a previous section lives; if the recorded group is empty, reconcile the AVD files (delete: directory and `.ini` absent or both present; create/replace: both present and parseable) and delete the record; otherwise refuse `LEASE_NOT_GONE`. |
| any record with a launch identity in `identified` or later, not confirmed gone | re-verify identity immediately before signaling: the PID exists with the recorded start time (seconds and microseconds) and the recorded process group still has members. If so, send SIGTERM to the process group, wait up to 20 s for the gone barrier, then SIGKILL to the group if the identity still matches, and wait again. If the identity does not match (PID reused), do not signal; rely on the gone barrier. |
| any record without a launch identity (adopted or idle-handoff boots, `launch.phase = intent`) | if the device is registered and `emu avd name` matches, run held `emu kill` and the gone barrier; otherwise refuse `LEASE_NOT_GONE`, telling the operator to stop the emulator manually. |
| after any of the above | if confirmed gone (the containment requirement of item 4 is waived here: the operator asked), delete the record. Otherwise keep it and fail `LEASE_NOT_GONE`. |

Residual risk, documented in the CLI help: a recorded identity can match a reused
PID only if the start time also matches to the microsecond.

### `lease status`

Display data only, taken in one lock section. Per AVD name: aliases, API, form,
Play Store, serial, state (below), holder, record file, stale reason; plus records
for AVDs this host no longer defines, the root and the endpoint. Failure is an
error, never an empty fleet.

| Situation | State |
| --- | --- |
| no record, not running | `free` |
| live `lease` record | `leased` |
| stale `lease` record (except `stopping`) | `stale` |
| `lease/stopping` or `ordinary/stopping` | `stopping` |
| `idle` record and its boot still runs on its serial | `idle` |
| `idle` record whose boot is gone | `free` (the record is removed by the next mutation) |
| `ordinary/booting`, `ordinary/failed`, `sdk/writing` | `reserved` |
| corrupt | `corrupt` |
| no record, running | `unleased-running` |

### `lease maintenance on|off|status`

`on` writes `maintenance` (0600) under the lock; `off` removes it; `status` reports
it. Fresh roots start with maintenance off.

### Guarded ordinary start (`start NAME --mode quick|cold|wipe`)

| Record on the directory | Emulator | Result |
| --- | --- | --- |
| none | running | return the existing serial (no boot). |
| none | stopped | allocate a port, write `ordinary/booting` with launch intent, launch through the helper (mode `cold` adds `-no-snapshot-load`, `wipe` adds `-wipe-data`), wait unlocked for registration, then lock, require the same generation and remove the record. Boot completion is awaited after the record is removed. Registration timeout: mark `ordinary/failed`, keep it, fail `EMULATOR_START_FAILED` naming `lease recover --avd`. |
| `idle` | its boot runs | return the serial and remove the idle record (the emulator is now in unleased use). |
| `idle` | its boot is gone | remove the idle record after writing the new `ordinary/booting` record, then start. |
| `lease` (any state) | any | refuse `LEASE_HELD` (use `lease restart`/`lease acquire`). |
| `ordinary/stopping` | confirmed gone | remove and start. |
| any other record | any | refuse `LEASE_RESERVED` or `LEASE_CORRUPT_RECORD`. |

`start NAME --lease ID` on a stopped leased AVD is `lease restart`.

### Guarded ordinary stop (`stop --serial S`)

Resolve the AVD under the lock through `emu avd name` (unidentifiable: refuse
`ADB_QUERY_FAILED`).

| Record | Result |
| --- | --- |
| `lease` (any state) | refuse `LEASE_HELD` (`stop --lease ID` is `lease release --stop`). |
| none or `idle` | write `ordinary/stopping` (successor before removing any idle record), held `emu kill`, gone barrier, delete. On timeout keep `ordinary/stopping`: it blocks every start until a later operation sees the gone barrier pass. |
| `ordinary/stopping` | finish through the gone barrier. |
| other reservation or corrupt | refuse `LEASE_RESERVED` / `LEASE_CORRUPT_RECORD`. |

### Guarded SDK mutations (create, replace, delete, storage)

SDK downloads and license acceptance happen before locking and are revalidated
before the mutation.

| Record on the name/directory | Result |
| --- | --- |
| none, AVD not running | write `sdk/writing`, run the SDK command as a held command (handshake as `hold`: the record stores helper and child identity and process group before permission), wait for exit, reconcile files, remove the record. If Node dies, the record stays until `lease recover` or the next operation proves the writer gone. |
| `idle` whose boot is gone | remove it (after writing the `sdk` record), proceed. |
| `lease` | refuse `LEASE_HELD`. Leased delete, replace and wipe-and-start are refused in the first release. |
| running (any record or none) | refuse `EMULATOR_ALREADY_RUNNING`. |
| any reservation or corrupt | refuse `LEASE_RESERVED` / `LEASE_CORRUPT_RECORD`. |

`create` also checks the new name: an existing record or AVD with that name, or a
directory another AVD uses, refuses.

### Guarded settings write (pinned target)

A pinned target is `{avd, path, serial, bootId, authority}`, where authority is a
lease ID or the launch generation of a guarded ordinary start. Each write, under the
lock: the record (lease: same ID, `ready`, not expired; ordinary: the start's
generation must be the last one recorded for the directory and no record other than
none may exist) matches; ADB shows the directory on the pinned serial; the boot ID
equals the pinned one. Then the `adb shell settings put` runs as a held command
through the package's held device client. Any mismatch refuses
`LEASE_TARGET_CHANGED`, and the target is not reused.

## Documented limits

- Outside actors (tools ignoring leases, the user) can reboot or kill an emulator.
  Checks detect a changed boot; nothing prevents it.
- An ADB command already dispatched by a killed CLI may still finish. Held commands
  keep the lock until they exit, but work dispatched outside the package does not.
- Work already dispatched by a holder when its lease changes is not recalled.
- A descendant that both closes the inherited lock descriptor and leaves its process
  group escapes the SDK-writer and held-command detection.
- Containment is verified per launcher/QEMU fingerprint pair and launch options;
  see [lease-protocol.md](lease-protocol.md#containment-allowlist).

## Deviations from the Python reference

1. Root is `~/.androperator/emulators/` with no environment override; schema 2;
   Python never reads it. The Python store is drained and fenced before activation
   (host procedure, phase 6).
2. Idle handoff checks the endpoint.
3. Idle and adopted boots carry no launch identity and are recovered only through
   the guest or by the operator.
4. Every record operation refuses an endpoint mismatch, and remote endpoints are
   refused.
5. Interrupted `stopping` is preserved and finished through the gone barrier.
6. Release of a changed boot or serial discards ownership and leaves that boot
   alone; restart refuses and leaves a replacement boot alone (as Python), and
   restart refuses an expired lease.
7. Finalization reads the boot ID before and after the marker write.
8. AVD home resolution honors `ANDROID_AVD_HOME`, then `ANDROID_USER_HOME/avd`,
   then `~/.android/avd`, for discovery and SDK execution alike.
9. Ordinary starts, ordinary stops and SDK mutations write reservations.
10. No automatic host signals: boot timeouts, restarts and releases of an
    unregistered launch keep the record for `lease recover` instead of SIGTERM.
11. Every launch goes through `lease-helper launch` with a persisted identity, and
    adds `-crash-report-mode disabled`.
12. `check` accepts `--avd` and makes `--serial` optional, and returns `expiresAt`.
13. The maintenance switch.
14. The marker path is `/data/local/tmp/androperator-lease` (Python:
    `/data/local/tmp/redux-lease`).
