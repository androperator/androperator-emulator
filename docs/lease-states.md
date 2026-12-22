# Emulator lease states

This is the authoritative state transition table for emulator leases in
`@androperator/emulator`. It is written from the Python reference implementation,
`validation/emulators/emulator_lease.py` in Action Launcher Redux as of
ActionLauncher/Redux#1402 (commit e2df8ec4b), with its tests, and records every
deliberate deviation from it. The engine and its tests follow this document;
[lease-protocol.md](lease-protocol.md) defines the commands, results and error
codes that expose it.

Leases are cooperative. They coordinate every tool that uses this package, on one
host, for one account. They cannot stop a process that ignores them. Leases are
supported on macOS on Apple silicon only. Elsewhere (Linux, Intel Macs) the package
keeps today's unleased behavior, and `lease` commands fail with
`LEASE_UNSUPPORTED_PLATFORM`.

## Terms

| Term | Meaning |
| --- | --- |
| Root | `~/.androperator/devices/`, resolved from the account's home directory (`getpwuid`), never from the environment. It holds `fleet.lock`, `leases/`, `logs/` and, when on, `maintenance`. Directories are mode 0700, files 0600. Tests inject a root only through the library's test fixture API. Network filesystems are refused. |
| Fleet lock | An exclusive `flock` on `fleet.lock`, taken through `lease-helper lock`. Every read that justifies a mutation, and the mutation itself, happen in one lock section. |
| AVD directory | The realpath of an AVD's content directory. Names that resolve to one directory are **aliases**; they share one emulator and one record. |
| Record | `leases/<name>.json`. Records are filed under a name and matched to AVDs by directory. |
| Records of a directory | Every record whose `path` is the directory, plus every record (including a corrupt one) whose file name is a name that resolves to the directory. |
| Lease ID | 8 lowercase hex characters. Idle records use `idle-` plus 8 hex, reservations `res-` plus 8 hex. |
| Launch generation | The `launch.id` of the record's current launch (8 hex). A new launch of the same lease gets a new generation. |
| Host boot | `kern.bootsessionuuid`, which changes on every host boot and does not move when the clock is set. |
| Process identity | `{pid, startSec, startUsec}`, read with `lease-helper procinfo PID` (the kernel's process start time, to the microsecond). A process matches an identity only if the PID exists with that exact start time. |
| Emulator process | For a serial `emulator-P` and a directory: the process listening on TCP `127.0.0.1:P`, the emulator console (found with `lsof -nP -iTCP@127.0.0.1:P -sTCP:LISTEN`; several lines from one PID count once), whose arguments name the AVD (`-avd N` or `@N`, for any alias or the filed name of one of its records). It does not need `-port` in its arguments, so emulators started by other tools (Android Studio, `emulator @N`) are identified too. No such listener, listeners from more than one PID, or a listener that does not name the AVD is "cannot tell" for that serial. |
| Boot ID | `/proc/sys/kernel/random/boot_id` read from the guest. It changes on every guest boot but is restored by a snapshot load. |
| Session | `{serial, bootId, process}`: a boot ID together with the identity of the emulator process serving the serial. A device is in a recorded session only when the serial lists the directory, the boot ID read from it matches, **and** its emulator process matches the recorded identity. The process identity rules out a snapshot restore of the same boot ID in another process. |
| Marker | `/data/local/tmp/androperator-lease` on the guest, holding the lease ID. Written with read-back, removed with an on-device compare-and-delete. |
| Cannot tell | ADB or `ps`/`lsof` failed or reached its time limit, a device or process could not be identified, or AVD files exist but could not be read. Unless a rule says otherwise, an operation that cannot tell fails `ADB_QUERY_FAILED` and changes nothing. |
| Endpoint | The ADB server a record's device actions go through, normalized (see [lease-protocol.md](lease-protocol.md#adb-endpoint)). |
| Held command | A command run under `lease-helper hold`, so the fleet lock stays held until it and its descendants exit, even if Node dies. Every held command has a time limit the helper enforces (see [lease-protocol.md](lease-protocol.md#held-commands)): at the limit it terminates the command's process group, so a hung command does not keep the lock (see [Documented limits](#documented-limits) for the exceptions). Device commands are held commands run through the package's held device client, which also exits on its own at a shorter per-command limit; a timed-out device command is "cannot tell". |
| Continuation section | A lock section that completes an operation already under way: registration bookkeeping, finalize, boot timeout. |

## Records

Every record has `schema: 2`, `kind`, `id`, `avd` (the name it is filed under),
`path` (AVD directory), `state`, `endpoint`, `note`, `createdAt` and `updatedAt`.
The other fields depend on kind and state. A field marked "set" is required and
non-null, "null" must be null, "opt" may be either, and a field not listed for a
state must be absent.

| Kind/state | `serial`, `port` | `session` | `launch` | Other |
| --- | --- | --- | --- | --- |
| `lease/booting` | set | null | opt (null for an adoption or idle handoff) | lease fields; `expected` (the session an idle handoff expects, else null) |
| `lease/ready` | set | set | opt | lease fields |
| `lease/stopping` | set | opt | opt | lease fields; `stoppingSince` set |
| `lease/failed` | set | opt | opt | lease fields |
| `idle/idle` | set | set | absent | `releasedBy` (lease ID) |
| `ordinary/booting` | set | null | set | `deadline` set; `replaces` |
| `ordinary/stopping` | set | opt | opt | `stoppingSince` set; `deadline` set when it has a launch; `replaces` |
| `ordinary/failed` | set | null | set | `deadline` set; `replaces` |
| `sdk/writing` | absent | absent | absent | `operation` (`create`, `replace`, `delete`), `name`, `helper` and `child` process identities, `pgid`, `hostBoot` |

Lease fields are `owner {label, worktree, host}`, `purpose`, `acquiredAt`,
`expiresAt`, `pinned` and `replaces`. `lease` and `ordinary` records carry
`replaces`: the ID of the record this one replaced when it was written (an idle or
stale record filed under another name), or null. `session` is `{bootId, process}` for the record's
`serial`. Only `ordinary/stopping` may
carry `bootId: null` (the guest could not be read when a guarded stop began); its
`process` is still required, and it counts only for [process match](#process-match),
never as being in the session.

`launch` is `{id, mode, pid, pgid, startSec, startUsec, hostBoot, launcher {path,
sha256}, qemu {path, sha256}, options, log, phase, registered}`.

- `qemu` is the QEMU binary the launcher selects for the options: the headless
  binary when `-no-window` is present, the windowed one otherwise.
- `phase`: `intent` (written before the helper starts), `identified` (helper identity
  persisted, permission not yet granted), `granted`, `exec-failed`, or
  `possibly-launched` (the exec-error pipe closed without a report).
- `pid`, `pgid`, `startSec`, `startUsec` are null in `intent`.
- `registered` becomes true when a lock section first finds the launch
  [registered](#classifications) (the single predicate "own launch registered").
  `qemu.path` is stored as a realpath. **Every** lock section that finds this, whatever the
  operation, sets the flag before it acts on the record, so a launch whose starter
  died during the boot is still recorded as registered.

Validation is strict. A record that does not parse, has unknown or missing fields,
an invalid kind/state pair, a field set that does not match the table, a
non-finite time, or names a different AVD than its file is **corrupt**.

Records are written atomically (temporary file in `leases/`, `fsync`, `rename`).
When a record replaces one filed under another name, the successor is written
before the other record is removed, so an interruption leaves an extra record,
never none. An unreadable `leases/` directory is an error, never an empty fleet.

## Invariants

1. Every mutation re-reads the records under the lock and compares the record ID
   **and** the launch generation it acts for. A mismatch refuses the action and
   leaves the newer record and its emulator alone.
2. Work that drops the lock (registration and boot waits) rechecks the generation
   when it takes the lock again.
3. `ready` is written only from `booting`, only after the expected serial is
   confirmed to list the directory (for a launched boot: own launch registered), the
   boot ID is read, the
   marker is written and read back, the boot ID is read again and matches, and the
   emulator process identity is read; the session is recorded with it.
4. `stopping` is written before any shutdown is dispatched and before any signal,
   by every operation including `lease recover`. A `stopping` record is never
   adopted, handed off or discarded. It is removed only after the gone barrier.
5. Nothing boots an AVD while it is [running](#classifications), or while any
   record exists for its directory after [reconcile](#reconcile).
6. A record is removed only after the gone barrier, except:
   - an `idle` record replaced by its successor (a handoff, or a guarded ordinary
     start returning the AVD's running emulator);
   - discarding ownership of a [foreign](#classifications) emulator (never for a
     `stopping` record);
   - removing an ordinary or lease record whose own launch is registered, once
     that start has succeeded;
   - removing a record created by this operation whose launch failed to exec;
   - replacing a stale, non-`stopping` lease by an adoption (`--reclaim
     --take-running`), which takes over the running emulator rather than stopping it;
   - completing an interrupted replacement ([reconcile](#reconcile) R0).
7. Ports are allocated only by the [port rule](#port-allocation).
8. The package sends **no automatic host signals**. Signals are sent only by
   `lease recover`, after re-verifying the recorded process identity, and by
   `lease-helper hold` to its own child's process group: SIGTERM when the held
   command reaches its time limit, and SIGKILL on every exit, before reaping, to end
   any member left behind. The helper is that child's parent and has not reaped it,
   so neither the PID nor the group can have been reused. Likewise the package kills
   its own host-tool children (`ps`, `lsof`, `sysctl`, `lease-helper procinfo`, the
   `lock` helper) that reach their time limit, before reaping them.
9. Every device action goes through the record's endpoint. Remote endpoints are
   refused everywhere.
10. When the records of a directory number more than one, the directory is in
    **conflict**: every operation on it refuses `LEASE_CONFLICTING_RECORDS`, except
    `lease status`, `lease renew` and `lease recover`.
11. When `maintenance` exists in the root, every new lease operation and guarded
    mutation refuses `LEASE_MAINTENANCE`, except `lease status`, `lease renew`,
    `lease check`, `lease release` (including `--stop` and `stop --serial S --lease
    ID`), `lease maintenance` and `lease recover`, so existing holders can drain. Continuation sections still run, so an
    operation already under way finishes or fails cleanly.

## Classifications

**Running.** A directory is running when ADB lists an emulator whose `emu avd name`
resolves to it, **or** `ps` shows a process whose arguments contain `-avd N` or
`@N` for any alias of it or the filed name of any of its records. ADB or `ps`
failure is an error ("cannot tell"), never "not running". An emulator ADB lists but
cannot identify (its console does not answer `avd name`) makes every directory
"cannot tell". An emulator whose console answers with a name that resolves to no
AVD on this host is identified: it runs no local directory, so it makes no
directory "cannot tell" and counts only toward orphans of that name. A listed serial
without a working console is identified as **no emulator** (another program that
registers with ADB under such a name, for example DroidSim) when exactly one process
listens on its ADB port (console port + 1), `ps` shows that process, and it is neither
QEMU nor runs an AVD. It runs no directory, its port stays taken, and `stop` and pins on
it refuse `EMULATOR_UNKNOWN_AVD`.

**Own launch alive** (a record whose launch reached `identified` and whose
`hostBoot` equals the current host boot): the recorded PID matches the recorded
process identity, or the recorded process group has a live member.

**Own launch registered** (one predicate, used for the `launch.registered` flag,
`own-registered`, R1, pinned-target issue and the starter's wait): own launch
alive, ADB lists the record's serial, `emu avd name` on it resolves to the
directory, and the serial's emulator process is one of these:

- The recorded launcher process itself (the same PID and start time), whatever
  program it runs now. `exec` keeps both, so a launcher that replaced itself with
  an emulator at another path, as ADBuddy's named emulators do, is still this launch.
- A member of the recorded process group whose executable (from `lease-helper
  procinfo`, as a realpath) is `launch.qemu.path`, unless the recorded PID now
  belongs to another process. A PID is not reused while its group has members, so
  that would mean the group ended and its ID was reused.

**Device state** of a record, the first that applies:

| State | Condition |
| --- | --- |
| `ours` | The record has a session and the device is in it. |
| `own-registered` | The record has no session, or is `stopping`, and its own launch is registered. |
| `own-unregistered` | Own launch alive and `launch.registered` is false. |
| `foreign` | The directory is running, and none of the above. |
| `absent` | The directory is not running. |

A record whose launch is alive and `launch.registered` is true but is not
registered right now (ADB does not list its serial, for example while the ADB server
restarts) is "cannot tell": the operation fails `ADB_QUERY_FAILED` and changes
nothing. The same holds for a record with a session whose serial ADB does not list
while the session's emulator process still runs (a handed-off or adopted emulator has
no launch to go by), and when the process serving a listed serial cannot be
identified. Exceptions: for a `stopping` record, F sends no `kill` and goes to the
gone barrier; boot timeout and `lease recover` handle it as their tables say.

So a recorded session that rebooted (a new boot ID in the same process) or was
replaced (the same boot ID in another process) is `foreign`, not ours, unless the
record is `stopping`. A boot-ID read failure on the record's serial, or "cannot
tell" for its emulator process, is an error that keeps the record
(`LEASE_BOOT_UNCONFIRMED`), except for a `stopping` record, where classification
continues as if the session did not match. Operations that are asked to stop the
emulator (`lease release --stop`, `lease restart`, `lease recover`) do not stop at
that error: they mark the record `stopping` first and classify it again under the
`stopping` rule, so a hung guest can still be stopped.

**Stale reason** (`lease` records only; never frees anything by itself):
`failed` → "failed"; `stopping` for more than five minutes → "stuck stopping";
expired (not `stopping`) → "expired"; owner host is this host and the owner
worktree no longer exists → "owner worktree deleted". A `stopping` record five
minutes old or less has no stale reason. Idle, ordinary, sdk and corrupt records
have no stale reason.

## The gone barrier

A record passes the gone barrier only when all of these hold, in one lock section:

1. The directory is not running (both ADB and `ps`; "cannot tell" fails).
2. If the record's launch reached `identified`: own launch is not alive.
3. If the record's launch reached `granted` or `possibly-launched` and
   `launch.registered` is false: the launcher and QEMU fingerprints and the exact
   launch options are on the [containment
   allowlist](lease-protocol.md#containment-allowlist), and both binaries still hash
   to the persisted values. Otherwise an unregistered launch is never confirmed gone
   automatically.

A record whose `launch.hostBoot` differs from the current host boot skips items 2
and 3: its identities are void after a host reboot, and item 1 alone decides.

Operations wait for the barrier with a bound (30 s unless stated), rechecking every
second inside the same lock section; on timeout they keep the record and fail
`LEASE_NOT_GONE`. When only item 3 fails they do not wait, because waiting cannot
change it.

## Shared steps

### Reconcile

Every operation except `lease status`, `lease renew`, `lease check` and `lease
maintenance` first reconciles the records of each directory it is about to act on,
in its lock section, before the conflict check. The first matching row applies to
each record; a record not matched is left for the operation's own table. Reconcile
checks the gone barrier **once, without waiting** (also inside F when R3 runs it),
so it never holds the lock for the barrier bound; a record that fails is left for
the operation's table.

| Step | Record | Condition | Action |
| --- | --- | --- | --- |
| R0 | `idle`, or a stale non-`stopping` `lease` | another record of the directory names it in `replaces` | remove (the replacement was decided when the successor was written) |
| R1 | `ordinary/booting`, `ordinary/failed` | own launch registered | remove (that start succeeded) |
| R2 | `ordinary/booting`, `ordinary/failed` | passes the gone barrier | remove |
| R3 | `ordinary/stopping` | after F, passes the gone barrier | remove |
| R4 | `sdk/writing` | the writer is gone: its `hostBoot` differs from the current host boot, or neither recorded identity (helper, child) matches a live process | reconcile the AVD files (below); if consistent, remove; if not, keep it (recover removes it and reports the inconsistency) |
| R5 | `idle` | the directory is not running (barrier item 1, checked first, so no guest read is needed) | remove |

R4 is safe because the lock is held: a process still holding the writer's inherited
lock descriptor would have kept this section from starting, so once the helper and
child are gone, a member left in the recorded process group (or an unrelated process
that reused its ID) is not writing under the lock. Recover reports such members in
`groupMembers`; a descendant that closed the descriptor and left the group is a
documented limit. File consistency: for `delete`, the AVD directory and its `.ini` are
both absent or both present; for `create` and `replace`, both are present and
parse, or both are absent (the command failed and left nothing). When the `.ini` is
absent, the directory is the record's `path`, or the default one. An idle record whose directory still runs is left for the operation's table.

### Stop (S)

For a record whose device state is `ours` or `own-registered`: mark the record
`stopping` (keeping its session), then, for a lease in `ours`, clear the marker,
then run the held console `kill` on the record's serial, then the gone barrier. A
failed barrier keeps the record `stopping`.

### Process match

A record without a launch that has a session **process-matches** when ADB lists the
directory on the record's serial and that serial's emulator process equals
`session.process`. It needs no guest read, so it works when the guest is hung or
adbd is offline (the console still answers), and the microsecond start time makes it
exact.

### Finish stopping (F)

For a `stopping` record. If the record has a launch, use its device state: for
`ours` or `own-registered`, run the held console `kill` again. If it has no launch,
run the `kill` only when it process-matches. Then the gone barrier. This lets a later operation finish a shutdown whose dispatch was
interrupted, and never kills an emulator that took the serial since.

### Port allocation

A port P is available to a record only when, in the current lock section:

1. P is an even port in 5554–5584.
2. No record other than the acting record, and records being replaced in this
   section, has `port` P or `serial` `emulator-P`. (A restart excludes only its own
   record.)
3. ADB lists no serial `emulator-P`.
4. Binding TCP `127.0.0.1:P` and `127.0.0.1:P+1`, with `SO_REUSEADDR`, both succeed
   (the sockets are closed at once).

A requested `--port` that is not available fails `LEASE_PORT_BUSY` (retryable).
Otherwise the lowest available port is used; none available fails
`LEASE_PORT_BUSY` (retryable).

### Launch

Any managed start, leased or ordinary, in one lock section:

1. Write the record with `launch.phase = intent`, the allocated port, the launch
   options and the SHA-256 of the launcher and the QEMU binary it selects for those
   options.
2. Run `lease-helper launch` with the fleet lock descriptor; persist the reported
   identity (`identified`); then persist `granted` (written and synced) **before**
   the permission byte is sent. A record is therefore never left `identified` once
   the program may have run.
3. On an exec-error report, record `exec-failed`; a record created by this operation
   is then removed (freeing the port), a restarted lease is marked `failed`.
4. EOF on the exec-error pipe without a report records `possibly-launched`, and the
   record is kept until registration or the gone barrier.

The helper holds the fleet lock until `execve`, so no other section can observe a
half-started launch. Launch options:

| Start | Options |
| --- | --- |
| lease acquire, lease restart | `-no-snapshot` (cold boot, no save, as Python) |
| ordinary `cold` (the default) | `-no-snapshot-load -no-boot-anim` (today's `start`) |
| ordinary `quick` | `-no-boot-anim` (loads the quickboot snapshot) |
| ordinary `wipe` | `-wipe-data -no-boot-anim` |
| every managed start | then `-crash-report-mode disabled` (without it `crashpad_handler` leaves the process group); then `-no-window` and `-no-audio` (lease starts unless `--window`/`--audio`; ordinary starts only with `--headless`, keeping today's windowed default); then allowlisted caller options, in the order given |

### Registration and boot wait

Unlocked: poll every 3 seconds. On every poll where ADB lists the expected serial
for the directory and the flag is not yet set, take the lock briefly, recheck the
generation, evaluate "own launch registered" and, if it holds, set
`launch.registered`.
Continue until `sys.boot_completed=1` (lease starts) or registration (ordinary
starts), up to the boot timeout (default 180 s).

**An emulator that exits ends the wait early.** Every poll also checks whether own
launch is alive. When two polls in a row find that it is not, a lock section
checks it again and that the directory is not running. If both hold, the launch has
exited: a lease start or registration wait continues as a boot timeout does, with
the errors below. Otherwise, or when anything cannot be read, the wait goes on. An
ordinary start that is waiting for its registered emulator to boot holds no record, and
only fails.

## Operations

"Refuse" means the operation fails with the named error and changes nothing. Every
table assumes the lock is held, the endpoint is local, maintenance is off (except
continuation sections), and [reconcile](#reconcile) has run. Rows apply in order;
the first match wins. "Endpoint differs" applies to operations that touch the
device; `lease renew` does not check it.

### `lease acquire`

Candidates are AVDs matching `--avd` exactly, or `--api`/`--form`/`--playstore`
(special forms `wear`, `tv`, `auto` only when asked). No candidate at all fails
`LEASE_NO_MATCHING_AVD` (the package never creates AVDs for a lease).
`--take-running` and `--reclaim` require `--avd`.

Each candidate directory is classified:

| Records of the directory | Emulator | Classification |
| --- | --- | --- |
| more than one | any | blocked: `LEASE_CONFLICTING_RECORDS` |
| one corrupt | any | blocked: `LEASE_CORRUPT_RECORD` |
| one `idle`, endpoint differs | any | blocked: `LEASE_ENDPOINT_MISMATCH` (*deviation: Python did not check the endpoint here*) |
| one `idle` | the device is in its session, and with `--port` its serial is `emulator-<port>` | **idle handoff** |
| one `idle` | otherwise (its emulator runs another session) | as "none", with the idle record removed after the successor is written |
| one `lease`, no stale reason | any | held: `LEASE_HELD` (retryable) |
| one `lease`, stale, no `--reclaim` | any | held: `LEASE_HELD` with the stale reason (retryable) |
| one `lease`, stale, `--reclaim`, endpoint differs | any | blocked: `LEASE_ENDPOINT_MISMATCH` |
| one `lease/stopping` (stuck), `--reclaim` | any | F as the reclaimer; if the barrier passes, remove the record and continue as "none, not running"; otherwise blocked `LEASE_NOT_GONE` |
| one `lease` (not `stopping`), stale, `--reclaim` | device state `own-unregistered` | blocked: `LEASE_NOT_GONE` (`details.recover = true`) |
| one `lease` (not `stopping`), stale, `--reclaim` | device state cannot tell | blocked: `ADB_QUERY_FAILED` (with `--avd`, the acquire fails) |
| one `lease` (not `stopping`), stale, `--reclaim` | running, ADB lists it, `--take-running`, and with `--port` the serial matches | **adopt**, replacing the stale record without the gone barrier |
| one `lease` (not `stopping`), stale, `--reclaim` | running, ADB lists it, `--take-running`, `--port` serial differs | blocked: `LEASE_PORT_BUSY` |
| one `lease` (not `stopping`), stale, `--reclaim` | running, ADB lists it, no `--take-running` | blocked: `LEASE_RUNNING_UNLEASED` |
| one `lease` (not `stopping`), stale, `--reclaim` | running, ADB does not list it | skipped (starting or shutting down; retryable) |
| one `lease` (not `stopping`), stale, `--reclaim` | not running | gone barrier required (blocked `LEASE_NOT_GONE` if it fails); then **boot**, replacing the stale record |
| one `ordinary` or `sdk` record (left by reconcile) | any | reserved: `LEASE_RESERVED` (retryable) |
| none | running, ADB lists it | with `--avd --take-running`: **adopt** (with `--port`, the serial must match, else blocked `LEASE_PORT_BUSY`); with `--avd` only: blocked `LEASE_RUNNING_UNLEASED`; without `--avd`: skipped (retryable) |
| none | running, ADB does not list it | skipped (starting or shutting down; retryable) |
| none | not running | **boot** |

Choice: with `--avd`, the single candidate's classification decides, and a blocked
classification or an error fails at once. Without `--avd`, blocked candidates and
candidates whose own classification fails (for example `LEASE_BOOT_UNCONFIRMED` for
a hung idle guest) are excluded with their codes; only a fleet-wide "cannot tell"
(ADB or `ps` failed, or a listed emulator cannot be identified) fails the acquire; the
first remaining candidate (in name order) classified **idle handoff** wins, else
the first classified **boot**. If nothing is chosen, `--wait D` retries every 10
seconds while any candidate is held, reserved or skipped, until `D` passes. It then
fails with that candidate's reason with `--avd`, or `LEASE_NONE_AVAILABLE` without
it (`details.excluded` lists blocked candidates and their codes).

**Boot**: allocate a port, write `lease/booting` (successor first, `replaces`
naming any replaced record), launch, wait unlocked, finalize.

**Adopt** and **idle handoff**: write `lease/booting` with the running serial and no
launch; a handoff sets `expected` to the idle record's session. Finalize.

**Finalize** (continuation section): require the same lease ID and generation
(else `LEASE_NOT_FOUND`) and state `booting`. A record that is no longer `booting`
is never revived: a `stopping` record is finished with F (removed only if the
barrier passes), a `failed` record is left alone, and the operation fails
`LEASE_NOT_READY`. Read the boot ID
on the expected serial, which must still list the directory (every boot; for a
launched boot, own launch must also be registered, so a different emulator that took
the port is never marked; otherwise the lease is marked `failed` with
`LEASE_BOOT_UNCONFIRMED` before any guest write); write and read back the marker; read the boot ID again (*deviation: Python read it
only before the marker*); read the serial's emulator process identity. For a
handoff, the boot ID and process must equal `expected`. On a mismatch or failure, a
handoff writes a fresh `idle` record for `expected` when the device is still in
that session, and fails `LEASE_HANDOFF_FAILED`; otherwise the lease is marked
`failed` (`LEASE_BOOT_UNCONFIRMED` or `LEASE_MARKER_FAILED`). On success set
`ready` with the session. If the lease expired meanwhile, it stays `ready` and the
operation fails `LEASE_EXPIRED` with `details {lease, serial}`; the holder renews it
(as Python).

**Boot timeout or exit** (continuation section; require the same lease ID and
generation). An exit fails `EMULATOR_START_FAILED` with `details.exited = true` where
this section says `EMULATOR_BOOT_TIMEOUT`. An exit never frees an AVD by itself: a
descendant can leave the launch's group unseen, so the gone barrier still decides.
If the record is no longer `booting`, another operation has taken over: a
`stopping` record is finished with F (removed only if the barrier passes, else
kept), a `failed` record is left alone, and the operation fails
`EMULATOR_BOOT_TIMEOUT`. For a `booting` record:

| Device state | Result |
| --- | --- |
| `own-registered` | S. If the barrier passes, a fresh lease is removed and a restarted lease marked `failed`; if it fails, the record stays `stopping` and the operation fails `LEASE_NOT_GONE`. |
| `foreign` | leave it alone; a fresh lease is removed, a restarted lease marked `failed`. |
| `absent` and the gone barrier passes | as `foreign`. |
| otherwise (`own-unregistered`, cannot tell, or the barrier fails) | mark `failed` and keep the record; fail `EMULATOR_BOOT_TIMEOUT` with `details.recover = true`. |

The operation fails `EMULATOR_BOOT_TIMEOUT` in every row unless it says otherwise.
*Deviation: Python sent SIGTERM to its own launch.*

### `lease check --lease ID [--serial S] [--avd NAME ...]`

Refuses unless all hold, checked in this order: the record exists
(`LEASE_NOT_FOUND`); no conflict; endpoint matches; state `ready`
(`LEASE_NOT_READY`); `--avd`, when given, names the recorded AVD or any alias of its
directory (`LEASE_WRONG_DEVICE`); ADB shows the directory running on the recorded
serial, equal to `--serial` when given, and the serial's emulator process matches
the session (`LEASE_WRONG_DEVICE`, but `ADB_QUERY_FAILED` when ADB does not list the
serial while the session's process still runs); the marker equals the lease ID
(`LEASE_MARKER_MISMATCH`); the boot ID, read after the marker, equals the session's
(`LEASE_REBOOTED`); and, sampled after the last device read, the lease has not
expired (`LEASE_EXPIRED`). A marker or boot ID that cannot be read is a hung guest:
`LEASE_BOOT_UNCONFIRMED`, which only the holder can fix, with `lease restart`. Returns `{lease, avd, serial, bootId, expiresAt}`.
*Deviation: `--serial` became optional and `--avd` was added.*

### `lease renew --lease ID [--ttl D]`

Time is sampled inside the lock. Allowed for a `lease` record in any state,
including expired, until another task reclaims it, in a conflict and during
maintenance. Sets `expiresAt = now + ttl`. Idle, reservation and corrupt records:
`LEASE_NOT_FOUND`.

### `lease restart --lease ID`

| Condition | Result |
| --- | --- |
| expired | refuse `LEASE_EXPIRED` |
| endpoint differs | refuse `LEASE_ENDPOINT_MISMATCH` |
| conflict | refuse `LEASE_CONFLICTING_RECORDS` |
| state `stopping` | F |
| `ours` or `own-registered` | S |
| `own-unregistered` | mark the lease `failed`, keep it, fail `LEASE_NOT_GONE` (`details.recover = true`; a failed lease is stale, so recover acts on it) |
| `foreign` | refuse `LEASE_WRONG_DEVICE`, leaving that emulator alone |
| `absent` | gone barrier |

A failed barrier keeps the record (as `stopping` when S or F marked it) and fails
`LEASE_NOT_GONE`. Then the port: keep the recorded port if available under the
port rule (excluding this record); a pinned lease fails `LEASE_PORT_BUSY`
(stopped, lease kept) rather than move; otherwise allocate. Reset to `booting` with
a new launch generation (`session`, `stoppingSince`, `note`, `replaces` cleared), launch, wait
and finalize. A failed relaunch marks the lease `failed` and keeps it. Caller options are
checked and the launch (binaries and their hashes) is prepared before anything is stopped.

### `lease release --lease ID [--stop]`

| Condition | Result |
| --- | --- |
| endpoint differs | refuse `LEASE_ENDPOINT_MISMATCH` |
| conflict | refuse `LEASE_CONFLICTING_RECORDS` |
| state `stopping` | F, then delete (`--stop` is implied: a shutdown under way is finished, never undone) |
| `ours`, no `--stop` | clear the marker; replace the record with `idle` for this session |
| `ours`, `--stop` | S, then delete |
| `own-registered` | S, then delete (a launch that never confirmed its boot cannot be handed off) |
| `own-unregistered` | mark `failed`, keep it, fail `LEASE_NOT_GONE` (`details.recover = true`) |
| `foreign` | discard ownership: delete the record, leave that emulator alone; `stopped: false` |
| `absent` | gone barrier, then delete |

A failed barrier keeps the record (as `stopping` when S or F marked it; otherwise
`failed`) and fails `LEASE_NOT_GONE`; `release --stop` keeps the lease when the
emulator does not stop. ADB failures abort the release and keep the lease. Result
`{released, avd, stopped}`, `stopped` true only when this call stopped a boot.

### `lease recover --avd NAME`

The operator command for records that cannot clear themselves. It acts on the
records of the directory of `NAME` (any alias), after reconcile.

**Orphans.** An orphan is a record whose `path` is no current AVD's directory and
whose filed name resolves to no AVD (the AVD was deleted, or a guarded `create`
never finished). When `NAME` resolves to no AVD, recover acts on the records filed
under `NAME`: one whose `path` is still a current AVD's directory is a record of
that directory, and recover handles that directory as above. The rest are orphans
(`lease status` lists them as `orphans`). There is no directory to reconcile, so
each orphan is handled on its own, using its filed name as its only alias, after
the same preconditions as other records (a live lease, an `ordinary/booting` record
before its deadline and a corrupt record are skipped): an `sdk/writing` record whose
writer is gone by R4's condition is removed and reported `inconsistent`, and one
whose writer is not gone is skipped (`LEASE_NOT_GONE`). Any other orphan is removed
only if the gone barrier passes for it with recover's waivers (no ADB-listed
emulator's console names it, no `ps` process names it, and its own launch is not
alive); if its own launch is alive, recover marks the orphan `stopping` (step 2)
and then runs step 4's identity-verified signal path. Otherwise it is kept (`LEASE_NOT_GONE`). Removing orphans frees their ports
and their name for `create`. An orphan whose emulator still runs without a live own
launch is kept until that emulator is stopped outside the package (see
[Documented limits](#documented-limits)).

Preconditions, per record: a `lease` record with no stale reason is skipped
(`LEASE_HELD`); an `ordinary/booting` record before its `deadline` (boot timeout plus
60 s) is skipped (`LEASE_RESERVED`); an `sdk/writing` record whose writer is not gone
by R4's condition is skipped (`LEASE_NOT_GONE`); a corrupt record is skipped
(`LEASE_CORRUPT_RECORD` with its file path; the operator inspects and deletes it); any
other record made through another ADB endpoint is skipped (`LEASE_ENDPOINT_MISMATCH`),
because this server's device list says nothing about its emulator.
Skipped records are left untouched and the other records are still processed. No
records before reconcile: `LEASE_NOT_FOUND`. Records reconcile removed are reported
with `action: "removed"`; if none remain, recover succeeds.

Then, for each record not skipped. A record whose only classification failure is
`LEASE_BOOT_UNCONFIRMED` (its serial is listed for the directory but its boot ID or
serving emulator process cannot be read) is not "cannot tell" here: as
[Classifications](#classifications) says, recover marks it `stopping` (step 2) and
classifies it again under the `stopping` rule. Otherwise, if its device state cannot
be classified ("cannot tell", including a fleet-wide ADB failure) and its own launch
is alive (which needs no ADB), recover marks it `stopping` and goes straight to step
4's signal path, which targets the exact recorded identity; step 6 then keeps it
unless the barrier can be checked. Any other record whose state cannot be classified
is kept unchanged (`kept`, `ADB_QUERY_FAILED`).

1. If its device state is `foreign` and it is not `stopping`: discard ownership (as
   release does) and go to the next record.
2. Otherwise, unless it is `sdk/writing`, mark it `stopping` before any further
   step: a `lease` or `ordinary` record keeps its kind and fields; an `idle` record
   is replaced by an `ordinary/stopping` record with the same serial and session.
3. If its device state is `ours` or `own-registered` (for a record without a
   launch: it [process-matches](#process-match)): run the held console `kill`,
   then wait up to 20 s for the barrier.
4. If the record has a launch whose own launch is still alive (registered or not,
   after step 3 or without it): re-verify immediately before signaling (the PID
   matches the recorded process identity, and the recorded process group still has
   members). If it matches, send SIGTERM to the process group, wait up to 20 s for
   the barrier, then send SIGKILL to the group if the identity still matches, and
   wait again. If it does not match, send nothing.
5. `sdk/writing` (its writer is gone, so reconcile kept it only because its files
   are inconsistent): delete the record and report the inconsistency in its
   `records` entry (`inconsistent`).
6. Delete the record if it passes the gone barrier with recover's waivers: item 3
   (containment) is waived, and item 2 is waived when the recorded PID no longer
   matches its process identity (remaining group members are reported in its
   `records` entry as `groupMembers`, since the group ID may have been reused). Otherwise keep
   it (`stopping`) and fail `LEASE_NOT_GONE`.

Afterwards: if any record was skipped or kept, fail with the first skip or keep
reason (`LEASE_CONFLICTING_RECORDS` listing the files when more than one record
remains), with `details.records` in the same shape as the success data.

Residual risk: a recorded identity can match a reused
PID only if the start time also matches to the microsecond.

### `lease status`

Display data only, taken in one lock section without reconcile. Per AVD name:
aliases, API, form, Play Store, serial, state (below), holder, record file(s),
stale reason; plus records for AVDs this host no longer defines, the root, the
endpoint and the maintenance switch. Failure is an error, never an empty fleet.

| Situation | State |
| --- | --- |
| conflict or a corrupt record | `corrupt` |
| `lease/stopping` or `ordinary/stopping` | `stopping` |
| live `lease` record | `leased` |
| stale `lease` record | `stale` |
| `idle` record that [process-matches](#process-match) (no guest read) | `idle` |
| `ordinary/booting`, `ordinary/failed`, `sdk/writing` | `reserved` |
| no record (or an idle record whose session is gone), running | `unleased-running` |
| no record (or an idle record whose session is gone), not running | `free` |

### `lease maintenance on [--require-empty] | off | status`

`on` writes `maintenance` (0600) under the lock. With `--require-empty` it first
refuses `LEASE_NOT_EMPTY` if any record exists, checked in the same lock section,
for the rollback procedure. `off` removes it; `status` reports it. Fresh roots
start with maintenance off.

### Guarded ordinary start (`start NAME [--mode cold|quick|wipe]`)

| Records of the directory | Emulator | Result |
| --- | --- | --- |
| conflict, corrupt | any | refuse `LEASE_CONFLICTING_RECORDS` / `LEASE_CORRUPT_RECORD` |
| `lease` (any state) | any | refuse `LEASE_HELD` (use `start NAME --lease ID`) |
| `idle` | the device is in its session | return that serial with `started: false`, and remove the idle record (the emulator is now in unleased use) |
| `idle` (left by reconcile) | otherwise | treat as "none"; the idle record is removed after the successor is written, or before the serial of an emulator from a later boot is returned |
| any other record | any | refuse `LEASE_RESERVED` |
| none | ADB lists it | return the existing serial with `started: false` after the boot wait below |
| none | running, ADB does not list it | refuse `EMULATOR_ALREADY_RUNNING` ("starting or stopping; retry") |
| none | not running | allocate a port, write `ordinary/booting`, launch, wait unlocked for registration. Then (continuation section): if the record is still the same generation and still `ordinary/booting`, remove it; if it is the same generation but another operation marked it `stopping`, finish it with F (remove it only if the barrier passes) and fail `EMULATOR_START_FAILED` (`details.recover = true` when kept); if it is gone, succeed only if own launch is registered by the launch handle's identity. Boot completion is awaited after that. Registration timeout (continuation section, same generation, and still `ordinary/booting`; a record another operation marked `stopping` is finished with F and removed only if the barrier passes): `own-registered`: S, then remove (if the barrier fails, the record stays `ordinary/stopping`); `foreign`, or `absent` with the barrier passing: remove; otherwise mark `ordinary/failed` and keep it. An emulator that exits before it registers is handled the same way, with `details.exited = true`. Fail `EMULATOR_START_FAILED` (`details.recover = true` when kept). |

A start waits for boot unlocked and holding no record, whether it launched the emulator
or found it running. It then decides in a section, by the directory's records: a conflict
or corrupt record refuses as above; a `lease` refuses `LEASE_HELD`; an `idle` record of the
device's session is removed; any other reservation refuses `LEASE_RESERVED`. The start
fails `EMULATOR_START_FAILED` unless the serial is still served by the emulator it
launched or found.

`start NAME --lease ID` acts on that lease, after the checks `lease restart` makes
for expiry, endpoint and conflict, and only when the lease's directory is the
directory of `NAME` (else `LEASE_WRONG_DEVICE`): if its device state is `ours`, it
returns the lease's serial with `started: false`; if it is `absent`, it is `lease
restart`; any other state refuses as `lease restart` would, or, changing nothing,
`LEASE_NOT_READY` for `ours`/`own-registered` records that are not `ready` (a `stopping`
one included) and for a `booting` record whose launch has not registered yet (another
start of this lease may be waiting for it; if none is, `lease restart` acts on it). The
decision and the relaunch happen in one lock section. The restart uses lease
options (`-no-snapshot`, headless). `--mode` is refused with `--lease`
(`LEASE_OPTION_REFUSED`; a leased wipe is not offered), and `--headless` is accepted
and changes nothing; `lease restart --window` gives a window.

### Guarded ordinary stop (`stop --serial S`)

Resolve the directory under the lock through `emu avd name` on `S`
(unidentifiable: refuse `ADB_QUERY_FAILED`; not listed: `EMULATOR_NOT_RUNNING`; a
name that resolves to no local AVD: refuse `EMULATOR_UNKNOWN_AVD` with the name,
since the package manages only local AVDs).

| Records of the directory | Result |
| --- | --- |
| conflict, corrupt | refuse |
| `lease` (any state) | refuse `LEASE_HELD` (use `stop --serial S --lease ID`) |
| none or `idle` | identify the emulator process of `S` (no guest read; if it cannot be identified, refuse `ADB_QUERY_FAILED` before writing anything) and read the boot ID (null when it cannot be read, for a hung or still booting guest); write `ordinary/stopping` with serial and session `{bootId, process}` (successor first, then remove the idle record), held console `kill`, gone barrier, delete. On timeout keep `ordinary/stopping` (it blocks every start until F passes the barrier) and fail `LEASE_NOT_GONE`. |
| other reservation (left by reconcile) | refuse `LEASE_RESERVED` |

`stop --serial S --lease ID` is `lease release --stop`, and refuses
`LEASE_WRONG_DEVICE` unless `S` is the lease's serial.

### Guarded SDK mutations (create, replace, delete)

SDK downloads and license acceptance happen before locking and are revalidated
before the mutation. "Running" is the classification above (ADB **and** `ps`).
Only these `avdmanager` operations write `sdk` records.

| Records of the name and directory | Result |
| --- | --- |
| conflict, corrupt | refuse |
| `lease` | refuse `LEASE_HELD`; leased delete, replace and wipe-and-start are refused in the first release |
| other record (left by reconcile, except a removable `idle`) | refuse `LEASE_RESERVED` |
| any, running | refuse `EMULATOR_ALREADY_RUNNING` |
| none or `idle`, not running | write `sdk/writing` (successor first), run the SDK command as a held command with a 120 s limit (the record stores helper and child identities and process group before permission), wait for `hold` to exit (the writer is then gone by R4's condition; if the exit report names `groupSurvivors`, keep the record for R4 and recover rather than removing it), reconcile files, and remove the record if they are consistent; if not, keep it for `lease recover` to report. A command that reached its limit (the helper terminated its group) fails `LEASE_COMMAND_TIMEOUT` after the same file check. If Node dies, the record stays until R4 or `lease recover` proves the writer gone. |

`create` also checks the new name: an existing record or AVD with that name refuses, and so
does a half-removed AVD (only its `.ini`, or only its directory). `delete` accepts an AVD with an
`.ini` and no usable directory. A command that fails on an already half-removed AVD leaves no record.
`create` and `replace` write `<avd home>/<name>.avd`, whatever an existing `.ini` says, and
`replace` deletes what is there. If that directory (symlinks resolved) is not the AVD's own,
both refuse when another AVD, a record or a running emulator uses it, and neither accepts a
path argument.

### Storage edits

`storage` (data partition size) is an in-process edit of the AVD's `config.ini`
inside one lock section: reconcile; refuse on a conflict, a corrupt record, any
`lease` (`LEASE_HELD`) or other remaining record (`LEASE_RESERVED`), or if the
directory is running (`EMULATOR_ALREADY_RUNNING`); then write the file atomically
(temporary file, `fsync`, `rename`). It writes no record.

### Pinned targets and guarded settings writes

A pinned target is `{avd, path, serial, session, authority}`:

| Issued from | Authority and issue checks |
| --- | --- |
| a launch handle from a guarded ordinary start | `unleased`. The directory has no record, and own launch is registered by the handle's identity (PID, start time, process group) on the handle's serial. The session is read and pinned. A superseded or unidentifiable launch refuses `LEASE_TARGET_CHANGED`. |
| a lease ID | `lease`. The record is `ready`, not expired, endpoint matches, and the device check of `lease check` passes. The lease's session is pinned. |
| a serial (provisioning of an existing boot) | `unleased`. The serial's console names a local AVD (a name that resolves to no local AVD refuses `EMULATOR_UNKNOWN_AVD`), its directory has no record, no record of any directory or orphan carries that serial or is filed under that name, and ADB lists it on that serial. The session is read and pinned at selection. |

Each write, under the lock: the authority still holds (lease: same ID, `ready`, not
expired; unleased: the directory still has no record and no record of any directory or orphan carries the serial or is filed under the AVD's name; a handle-issued target also
rechecks that the handle's launch process identity still matches), and the device
is in the pinned session. Then the write runs as a held command through the held
device client. Any mismatch refuses `LEASE_TARGET_CHANGED`, and the target is not
reused. If the device cannot be read, the write fails `ADB_QUERY_FAILED`, nothing is sent and
the target stays valid.

## Phones

Physical devices are leased and held under the same fleet lock, with the same owner,
expiry and lease IDs, but as plain records: a phone lease has no states, session,
marker or endpoint, and the emulator operations above never read phone records
(except `lease status` and `maintenance on --require-empty`).

**What a phone lease does not do.** Leasing, holding, checking and `lease status` never
reboot, stop, wipe or unlock a phone and never write to it: they run only `getprop`
and one read of `boot_id`. A lease gives its holder no permission to change the
phone's data, settings or apps; that still comes from the phone's owner.

### Phone records

One file per phone, `phones/<hardware serial>.json`, written atomically and validated
as strictly as AVD records:

| Kind | Fields |
| --- | --- |
| `phone` (a lease) | `schema`, `kind`, `id`, `phone`, `model`, `owner`, `purpose`, `acquiredAt`, `expiresAt` |
| `hold` | `schema`, `kind`, `phone`, `model`, `note`, `createdAt`, `endedLease` |

`phone` is the hardware serial (`ro.serialno`), so a phone connected over USB and
Wi-Fi, or through a second local ADB server, is one phone. A serial must match
`[A-Za-z0-9][A-Za-z0-9_.-]{0,63}`.

### Finding a phone

Phones are read before the lock is taken, never under it, so a phone that does not
answer cannot keep other tools waiting. ADB's device list is read, then every listed
device in state `device` except `emulator-<port>` is asked, in parallel and for at
most 5 seconds, for its hardware serial, model, emulator properties and boot ID. A
device whose `ro.kernel.qemu` or `ro.boot.qemu` is `1` is an emulator attached over TCP
(phones may define these as `0`).

| The name given | Result |
| --- | --- |
| an `emulator-<port>` serial, or a device that is an emulator | refuse `INVALID_ARGUMENT` |
| the hardware serial or an ADB name of one connected phone | that phone, even when another of its connections (its USB name is also its hardware serial) does not answer |
| an ADB name that matches no phone above, whose device is not in state `device` or does not answer | refuse `PHONE_NOT_CONNECTED` |
| an ADB name of one phone that is also another's hardware serial | refuse `PHONE_UNIDENTIFIED` |
| no connected phone | refuse `PHONE_NOT_CONNECTED`; `details.unreadable` lists devices that could not be read |

A phone with an empty or unsupported hardware serial is refused `PHONE_UNIDENTIFIED`, and so
is a serial reported by several devices whose boot IDs differ or cannot all be read:
some devices share a factory serial. A phone is never picked for the caller.

### Phone operations

| Operation | Behavior |
| --- | --- |
| `lease acquire --phone S` | Free: write the lease. Live lease: `LEASE_HELD` (retryable). Stale (expired, or its owner's worktree on this host is gone): `LEASE_HELD` with the stale reason, or replaced with `--reclaim`. Hold: `PHONE_ON_HOLD`, whatever the flags. `--wait` retries `LEASE_HELD`, and a phone that disconnected since the first lookup, every 10 seconds; it reads the record only, and the phone again once the record is free. |
| `lease check` | The lease exists and has not expired, the phone is connected, and `--serial`, if given, is one of its current names. The record is read again after the phone answered. A reboot or reconnect does not end a phone lease. |
| `lease renew`, `lease release` | The phone need not be connected. |
| `lease release --stop`, `lease restart`, `stop --lease`, `start --lease`, pinned targets, `lease check --avd` | refuse `LEASE_WRONG_DEVICE` |
| `lease hold --phone S` | Writes a `hold`, which replaces a lease at once: its holder's next command fails `PHONE_ON_HOLD`. The result names the ended lease. Holding again keeps the first hold's time and ended lease, and its note unless a new one is given. |
| `dhu-start S [--lease ID]` | The package's only command that uses a phone. Before it sends the phone anything but the reads above, a hold refuses `PHONE_ON_HOLD`, and a lease refuses `LEASE_HELD` unless `--lease` names it and it is live. A phone that cannot be read refuses `PHONE_NOT_CONNECTED`. A hold or an expiry does not stop a head unit that is already running. An emulator's lease is checked only when `--lease` is given. |
| `lease unhold --phone S` | Removes a hold, never a lease. The ended lease does not come back (`LEASE_NOT_FOUND`). |

Hold and unhold accept a recorded phone that is not connected, by its hardware serial, and
run during maintenance, as do check, renew and release. A corrupt phone record refuses
`LEASE_CORRUPT_RECORD` for that phone only; `lease status` names the file, which the
operator removes by hand. `maintenance on --require-empty` counts phone leases and corrupt
phone records, not holds.

A hold is how a phone's owner keeps agents off it. It is a request that this package
enforces for leases, not a security control: any tool can still run `adb` against the
phone, and any process on the account can run `unhold`. Agents must not end a hold
unless the owner asks them to. Phone leases and holds apply on this Mac only.

## Documented limits

- Outside actors (tools ignoring leases, the user) can reboot or kill an emulator.
  Checks detect a changed session; nothing prevents it. An outside tool can also
  start an emulator between a check and a device command in the same section.
- An ADB command already dispatched by a killed CLI outside the package may still
  finish. Held commands keep the lock until they exit or reach their time limit.
- A guarded settings write that times out or is cut off may still take effect on the guest after
  the lock is released: closing the host connection does not cancel a command the
  guest already started. The write reports `ADB_QUERY_FAILED` with
  `details.mayHaveApplied: true`, and the caller must treat the setting as unknown.
  A timed-out `kill` needs no such note: the gone barrier decides.
- Work already dispatched by a holder when its lease changes is not recalled.
- A descendant that both closes the inherited lock descriptor and leaves its
  process group escapes the SDK-writer and held-command detection.
- An emulator whose AVD this host no longer defines (deleted while it ran, or
  started from another AVD home) cannot be stopped by the package unless a record's
  own launch started it; its orphan record stays until the emulator is stopped
  outside the package.
- The held-command time limit depends on the helper staying alive. A helper killed
  with SIGKILL leaves its child running with the lock and no limit, and a
  descendant that leaves the child's process group but keeps the lock descriptor is
  not reached by the helper's group signals. A group member (the child included)
  that survives SIGKILL, such as one in an uninterruptible kernel wait, is reported
  in `groupSurvivors` and also keeps the inherited lock. Each keeps the lock until it exits;
  `details.holders` on `LEASE_LOCK_TIMEOUT` names it for the operator.
- A process group ID can be reused after its group ends; `own-registered` also
  requires the serial's emulator process in that group and that the leader's PID has not
  gone to another process, and recover reports, rather
  than trusts, group members once the leader identity is gone.

## Deviations from the Python reference

1. Root is `~/.androperator/devices/` with no environment override; schema 2;
   Python never reads it. The Python store is drained and fenced before activation
   (host procedure, phase 6).
2. Idle handoff checks the endpoint.
3. Idle and adopted boots carry no launch identity and are recovered through the
   guest or by the operator.
4. Every operation that touches the device refuses an endpoint mismatch, and remote
   endpoints are refused. `lease renew` does not check the endpoint.
5. Interrupted `stopping` is preserved and finished through F.
6. Own launches are identified by persisted process identity (PID, microsecond start
   time, process group) rather than by `ps` command line alone, and a session is a
   boot ID plus the emulator process identity, so a snapshot restore is not taken
   for the recorded boot.
7. Finalization reads the boot ID before and after the marker write.
8. AVD home resolution honors `ANDROID_AVD_HOME`, then `ANDROID_USER_HOME/avd`, then
   `~/.android/avd`, for discovery and SDK execution alike.
9. Ordinary starts, ordinary stops and SDK mutations write reservations, and every
   operation reconciles leftover records first.
10. No automatic host signals: boot timeouts, restarts and releases of an
    unregistered launch keep the record for `lease recover` instead of SIGTERM.
11. Every launch goes through `lease-helper launch` with a persisted identity and
    adds `-crash-report-mode disabled`.
12. `check` accepts `--avd`, makes `--serial` optional and returns `expiresAt`.
13. The maintenance switch and conflict detection (more than one record for a
    directory blocks it).
14. The marker path is `/data/local/tmp/androperator-lease` (Python:
    `/data/local/tmp/redux-lease`).
15. The owner label variable is `ANDROPERATOR_LEASE_OWNER` (Python:
    `EMULATOR_LEASE_OWNER`).
16. Ports are allocated by an explicit rule that also probes the host with a bind.
