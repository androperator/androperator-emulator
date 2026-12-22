// What to do next, for an agent that reads the CLI's envelope: `error.hint`, or `hint`
// beside `data`. A hint says what the message and details do not: the safe next command,
// and the obvious wrong move. It never quotes text another holder wrote (purpose, owner,
// note) and never repeats another holder's lease ID, which is what authorizes acting on
// that lease; only checked lease IDs, serials and AVD names are inserted.
import { CLI_NAME } from "./commands.js";

type Details = Record<string, unknown>;

const LEASE_ID = /^[0-9a-f]{8}$/;
const SERIAL = /^emulator-\d+$/;
/** Any name ADB shows for a phone: a hardware serial, an address or an mDNS name. */
const PHONE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const AVD_NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;

const checked = (value: unknown, pattern: RegExp, placeholder: string): string =>
  typeof value === "string" && pattern.test(value) ? value : placeholder;

/** The host could not be checked: ADB, `ps`, `lsof` or the AVD home, for a moment or for good. */
const CANNOT_TELL = "Retry once in a few seconds. If it fails again, report the message to the user: a sandbox or a permission can block ps, lsof or the AVD folder. Do not restart the ADB server: other tasks share it.";

const TRANSIENT = "It is starting or stopping. Retry once in a minute. If it is still in that state, use another AVD and tell the user.";

/** Guidance for a failure of this package, or undefined when the message is enough. `cli` is the command prefix to name. */
export function errorHint(error: { code?: string; details?: unknown }, cli: string = CLI_NAME): string | undefined {
  const details: Details = typeof error.details === "object" && error.details !== null ? error.details as Details : {};
  const has = (key: string) => details[key] !== undefined && details[key] !== null;
  const lease = checked(details.lease, LEASE_ID, "ID");
  const name = checked(details.avd ?? details.name, AVD_NAME, "NAME");
  const serial = checked(details.serial, SERIAL, "SERIAL");
  const phone = checked(details.phone, PHONE_NAME, "SERIAL");
  const recover = `\`${cli} lease recover --avd ${name}\``;
  const release = `\`${cli} lease release --lease ${lease} --stop\``;
  const restart = `\`${cli} lease restart --lease ${lease}\``;
  const acquire = (flags: string) => `\`${cli} lease acquire ${flags}--purpose P\``;
  const check = `\`${cli} lease check --lease ${lease}\``;

  if (Array.isArray(details.records)) return recoverHint(error.code, details.records);
  switch (error.code) {
    case "LEASE_HELD": {
      if (!has("holder")) return TRANSIENT;
      const stale = (details.holder as { staleReason?: unknown } | undefined)?.staleReason;
      if (has("phone")) {
        return stale
          ? `This lease is stale, but its holder may still be working. If it is your own, renew or release it. Otherwise ask the user. Run \`${cli} lease acquire --phone ${phone} --reclaim --purpose P\` only after the holder or the user confirms that work has stopped.`
          : `This phone is leased. If the lease is your own (\`${cli} lease status\` shows its worktree and purpose), use its ID: \`${cli} lease check --lease ID\` returns the phone's current serial for \`${cli} dhu-start SERIAL --lease ID\`. If it is not, do not use its ID: run \`${cli} lease acquire --phone ${phone} --wait 15m --purpose P\` once, and if that fails too, ask the user. Expiry alone does not free it.`;
      }
      return stale
        ? `This lease is stale, but its holder may still be working. If it is your own, renew or release it. Otherwise use another AVD. Only after the holder or the user confirms that work has stopped, run ${acquire(`--avd ${name} --reclaim `)}, or ${recover} if that AVD was deleted.`
        : `This is leased; \`${cli} lease status\` shows each lease's worktree and purpose. If the lease is your own, use its ID: \`${cli} start ${name} --lease ID\`, or \`${cli} lease release --lease ID\` before changing or deleting the AVD. If it is not, do not use its ID: run ${acquire("")} for any free AVD. Expiry alone does not free this one.`;
    }
    case "LEASE_RUNNING_UNLEASED":
      if (details.retryable) return TRANSIENT;
      return `Someone may be using this emulator without a lease. Use another AVD. Only if you started this emulator, or the user confirms nobody is using it, run ${acquire(`--avd ${name} ${details.reclaiming ? "--reclaim " : ""}--take-running `)}.`;
    case "LEASE_RESERVED":
      return `Another start, stop, create or delete is working on this AVD. Retry once in a minute. If it stays reserved after that command has ended, ${recover} clears what it left.`;
    case "LEASE_NONE_AVAILABLE":
      return details.retryable ? `Relax --api, --form or --playstore if the task allows, or run the acquire once with --wait 15m. If that fails too, more waiting will not help: \`${cli} lease status\` shows which AVDs are stale or running without a lease. Report those to the user.`
        : "Waiting will not help: every match is blocked (details.excluded). Relax the request, or report it to the user.";
    case "LEASE_NO_MATCHING_AVD":
      return `\`${cli} lease status\` lists each AVD's name, api, form and playStore. Wear, TV and automotive AVDs are matched only with --form or --avd.`;
    case "LEASE_MAINTENANCE":
      return "An operator has paused new leases and lifecycle changes. Check, renew and release still work. Do not turn maintenance off; ask the user.";
    case "LEASE_NOT_EMPTY":
      return `Maintenance was not turned on. \`${cli} lease status\` shows who holds these leases; ask the user whether to wait. Do not delete record files.`;
    case "EMULATOR_ALREADY_RUNNING":
      return "Stop it first only if you started it or hold its lease. Otherwise leave it alone. When it is only starting or stopping, retry once in a minute; if it is still running then, tell the user.";
    case "EMULATOR_UNKNOWN_AVD":
      return has("name")
        ? "This emulator uses another AVD home, or its AVD was deleted. Leave it running unless you started it. If you did, use the ANDROID_AVD_HOME you started it with."
        : "Another program registered this device with ADB. Leave it alone and use another device.";

    case "LEASE_NOT_FOUND":
      return has("lease") ? "This lease has ended, or the ID is wrong. Stop using its device and acquire a new lease." : undefined;
    case "LEASE_EXPIRED":
      return `Run \`${cli} lease renew --lease ${lease}\`, then ${check} before using the device again.`;
    case "LEASE_NOT_READY":
      if (details.state === "booting") return `The command booting it has not finished. If that command was killed or timed out, run ${restart}.`;
      if (details.state === "stopping") return `Run ${release} to finish stopping it.`;
      return `You still hold this lease. Run ${restart} to boot it again. If restart is refused, or you are done, run ${release}.`;
    case "LEASE_MARKER_FAILED":
      return `You still hold this lease. Run ${restart} to boot it again. If restart is refused, or you are done, run ${release}.`;
    case "LEASE_WRONG_DEVICE":
      if (has("phone")) return `This lease holds a phone, which leases never start, stop or restart. Use only a serial from ${check}. When done, run \`${cli} lease release --lease ${lease}\`.`;
      if (has("serial") || has("avd")) return "Use only the device this lease holds, given in details.";
      return noLongerCovers(cli, lease, acquire(""));
    case "LEASE_REBOOTED":
      return `This is still your emulator, but it rebooted, so your lease no longer covers it. To go on with it, run \`${cli} lease release --lease ${lease}\`, then ${acquire(`--avd ${name} --take-running `)}.`;
    case "LEASE_MARKER_MISMATCH":
      return noLongerCovers(cli, lease, acquire(""));
    case "LEASE_BOOT_UNCONFIRMED":
      return has("lease") ? `This device does not answer; it may be rebooting or hung. If you are done with it, run ${release}. Otherwise run ${check} once more in a minute; if that fails too, run ${restart}.` : undefined;
    case "LEASE_HANDOFF_FAILED":
      return "No lease was granted. Run the acquire again once. If it fails again, name another AVD than details.avd with --avd.";
    case "EMULATOR_BOOT_TIMEOUT":
      if (details.recover) return leftBoot(recover);
      if (details.leaseKept === true) return `You still hold this lease. Run \`${cli} lease restart --lease ${lease} --boot-timeout 5m\` once. If that fails too, run ${release} and report details.log, the emulator's output, to the user.`;
      if (details.leaseKept === false) return "No lease was kept. Acquire again once with --boot-timeout 5m. If that fails too, use another AVD and report details.log, the emulator's output, to the user.";
      return has("serial") ? `It may still be booting. Run \`${cli} wait ${serial} --timeout-ms 300000\` once. If that fails too and if you started it, run \`${cli} stop --serial ${serial}\`, then start the AVD again once. If it still does not boot, or you did not start it, leave it and report it to the user.` : undefined;
    case "LEASE_NOT_GONE":
      if (has("name")) return leftRecord(cli, name, recover);
      if (has("lease")) return `The emulator may still be running and you still hold the lease. Run ${release}. If that fails too, wait five minutes, then run ${recover}.`;
      if (has("serial")) return `It may still be shutting down. Check \`${cli} lease status\` before starting or deleting this AVD.`;
      return `The previous holder's emulator may still be running. Use another AVD. Run ${recover} only after the holder or the user confirms that work has stopped.`;
    case "LEASE_COMMAND_TIMEOUT":
      return details.recover ? leftRecord(cli, name, recover) : undefined;
    case "LEASE_PORT_BUSY":
      if (has("lease")) return `Retry the restart once. If the port is still taken, run ${release} and acquire again without --port.`;
      if (has("port") || has("serial")) return "Omit --port unless a tool needs that exact serial.";
      return "Every emulator port is in use. Release and stop the leases you no longer need, then retry. If none are yours, tell the user.";

    case "PHONE_ON_HOLD":
      return "The phone's owner has taken it back. Stop using it now, including any run in progress. Ask the user. Do not end the hold unless they tell you to.";
    case "PHONE_NOT_CONNECTED":
      return `\`${cli} lease status\` lists connected phones. If details.unreadable shows this one as unauthorized, its owner must accept the USB debugging prompt. Do not switch to another phone unless the task allows it.`;
    case "PHONE_UNIDENTIFIED":
      return has("phones") ? "Name the phone by its hardware serial from details.phones."
        : "This phone cannot be leased safely as connected. Do not use it; report it to the user.";

    case "ADB_QUERY_FAILED":
      return `Nothing is confirmed; the message says which check failed. ${CANNOT_TELL}`;
    case "LEASE_LOCK_TIMEOUT":
      return "Another lease command is running. Retry once in a minute. If it fails again, report details.holders to the user. Do not kill those processes or delete the lock file.";
    case "LEASE_STORE_ERROR":
      return "If you run in a sandbox, allow writes to the lease folder named in the message. Do not delete or edit lease files; report this to the user if it persists.";
    case "LEASE_HELPER_UNAVAILABLE":
      return "This install has no working lease helper. Ask the user to reinstall the package. Do not start or stop emulators with SDK tools instead.";
    case "LEASE_UNSUPPORTED_PLATFORM":
      return "Leases work only on Apple silicon Macs. start and stop still work here, but nothing keeps another task off the same emulator.";
    case "LEASE_ENDPOINT_MISMATCH":
      return "This record belongs to the ADB server in details.recorded. If the lease is yours, rerun with the ADB environment you acquired it with.";
    case "LEASE_REMOTE_ENDPOINT":
      return "Run this on the Mac that runs the emulators, with the variable in details.source unset or naming a local port.";
    case "LEASE_CORRUPT_RECORD":
      return "Use another device and report details.file to the user. Do not edit or delete it; recover does not clear it.";
    case "LEASE_CONFLICTING_RECORDS":
      return `Use another AVD. Run ${recover} only after \`${cli} lease status\` and the user confirm nobody is using this one: it can stop its emulator.`;
    case "EMULATOR_NOT_FOUND":
      return `\`${cli} list\` shows the AVD names.`;
    case "EMULATOR_NOT_RUNNING":
      return `\`${cli} status\` shows running serials. A serial can change between boots.`;
    case "EMULATOR_START_FAILED":
      if (details.recover) return leftBoot(recover);
      if (details.exited !== true) return undefined;
      return details.leaseKept === true
        ? `Read details.log, the emulator's output, for the cause. You still hold this lease. Run ${restart} once. If that fails too, run ${release} and report the cause to the user.`
        : "Read details.log, the emulator's output, for the cause. Nothing was left behind, so you can start it once more. If it exits again, use another AVD and report the cause to the user.";
    case "ANDROID_AVD_ALREADY_EXISTS":
      return "Use the existing AVD or pick another name. --replace erases its data: use it only if the user asked.";
    case "ANDROID_SDK_TOOL_MISSING":
      return "Set ANDROID_HOME to the Android SDK folder.";
    default:
      return undefined;
  }
}

/** The device is someone else's now, or not the one the lease took: only another AVD is sure to work. */
const noLongerCovers = (cli: string, lease: string, acquire: string) =>
  `This lease no longer covers the running device. Stop sending it commands. Run \`${cli} lease release --lease ${lease}\`, then ${acquire} for any free AVD.`;

const leftRecord = (cli: string, name: string, recover: string) =>
  `Your create or delete left a record. Run ${recover}, then \`${cli} inspect ${name}\`, then retry once. If it fails again, report it to the user.`;

/** A launch that never registered: restart and release refuse its record, and only recover clears it. */
const leftBoot = (recover: string) =>
  `This start left a record. Read details.log, the emulator's output, for the cause. Run ${recover}, then start it once more. If it fails again, report the cause to the user.`;

/** `lease recover` left something behind: running it again is rarely the answer. */
function recoverHint(code: string | undefined, records: Array<{ code?: unknown; state?: unknown } | null>): string {
  switch (code) {
    case "LEASE_HELD":
      if (records.some((entry) => entry?.code === "LEASE_HELD" && entry.state === "stopping")) {
        return "This lease is still being stopped. If it is yours, run recover again once five minutes have passed since that stop began. If it is not, use another AVD.";
      }
      return "Recover does not touch a live lease. Leave it and use another AVD.";
    case "LEASE_RESERVED":
      return "Another command is still starting this AVD. Use another AVD, or retry once in five minutes; if it is still reserved then, tell the user.";
    case "ADB_QUERY_FAILED":
      return `Some of it could not be checked, so its record was kept. ${CANNOT_TELL}`;
    case "LEASE_ENDPOINT_MISMATCH":
      return "A record belongs to another ADB server. Use another AVD and report details.records to the user.";
    case "LEASE_NOT_GONE":
      return "Recover could not confirm it stopped. Do not kill processes or delete records. Use another AVD and report details.records to the user.";
    default:
      return "Recover could not clear every record. Do not edit or delete record files. Use another AVD and report details.records to the user.";
  }
}

/** Guidance for a success whose data invites a mistake. `leases`: whether leases work here. */
export function resultHint(command: string, data: unknown, options: { leased: boolean; leases: boolean }, cli: string = CLI_NAME): string | undefined {
  const result = (data ?? {}) as Details;
  const lease = checked(result.lease, LEASE_ID, "ID");
  const serial = checked(result.serial, SERIAL, "SERIAL");
  switch (command) {
    case "lease acquire":
      if (result.phone !== undefined) {
        return `Use only ${checked(result.serial, PHONE_NAME, "SERIAL")}, and name it in every device command. Its serial can change; \`${cli} lease check --lease ${lease}\` returns the current one. Before expiresAt, run \`${cli} lease renew --lease ${lease}\`. When done, run \`${cli} lease release --lease ${lease}\`.`;
      }
      return `Use only ${serial}, and name it in every device command. Before expiresAt, run \`${cli} lease renew --lease ${lease}\`. When done, run \`${cli} lease release --lease ${lease}\`, or ${`\`${cli} lease release --lease ${lease} --stop\``} to shut the emulator down too.`;
    case "lease restart":
      return `Use ${serial} from now on; it can change on restart.`;
    case "lease check": {
      const left = result.expiresInSeconds;
      return typeof left === "number" && left < 300 ? `Expires in ${left} s. Run \`${cli} lease renew --lease ${lease}\` before a long step.` : undefined;
    }
    case "start":
      if (options.leased || !options.leases) return undefined;
      return result.started
        ? `No lease protects this emulator. To keep other tasks off it, run \`${cli} lease acquire --avd ${checked(result.avdName, AVD_NAME, "NAME")} --take-running --purpose P\`.`
        : `This emulator was already running and may be in use by another task. Confirm before changing it, or get your own with \`${cli} lease acquire --purpose P\`.`;
    default:
      return undefined;
  }
}
