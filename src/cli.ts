#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getDefaultRuntimeConfig, listRunningEmulators, listConfiguredAvds, inspectConfiguredAvd,
  createAvd, deleteAvd, waitForBootCompletion, ensureSystemImageInstalled, setAvdDataPartitionSize,
  listHardwareProfiles, listSystemImages, desktopHeadUnitStatus, installDesktopHeadUnit, runDesktopHeadUnit,
  leaseSupport, leaseStatus, acquireLease, acquirePhoneLease, holdPhone, unholdPhone, checkLease, renewLease, restartLease, releaseLease, recoverLease,
  setLeaseMaintenance, leaseMaintenanceStatus, startEmulator, stopEmulator, type StartMode } from "./index.js";
import { CLI_NAME, commands, leaseCommands } from "./commands.js";
import { errorHint, resultHint } from "./hints.js";

/** `hint` is added to the shape of the command that was meant. */
function usage(message: string, hint?: string): never {
  throw { code: "USAGE", message, details: { commands, example: `${CLI_NAME} inspect My_AVD` }, hint };
}

/** The shape of the command `argv` names, also when its options did not parse. */
function usageHint(argv: string[], extra: string | undefined): string {
  const at = argv.findIndex((token) => Object.hasOwn(commands, token));
  const sub = argv[at] === "lease" ? argv.slice(at + 1).find((token) => Object.hasOwn(leaseCommands, token)) : undefined;
  const shape = sub !== undefined ? leaseCommands[sub as keyof typeof leaseCommands] : at >= 0 && argv[at] !== "lease" ? commands[argv[at] as keyof typeof commands] : undefined;
  const use = shape === undefined ? `Run \`${CLI_NAME} --help\`.` : `Use: \`${CLI_NAME} ${shape}\`.`;
  return extra === undefined ? use : `${use} ${extra}`;
}

const FORMS = ["phone", "fold", "tablet", "wear", "tv", "auto"] as const;
const MAX_DURATION_SECONDS = 10 * 365 * 24 * 3600;

/** `<n>s|m|h`, or 0. A bare number is refused: it could mean seconds or minutes. */
function duration(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (value === "0") return 0;
  const match = /^(\d+)([smh])$/.exec(value);
  if (!match) usage(`--${flag} takes a number with a unit: s, m or h, for example 90s, 30m or 2h`);
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600 } as const)[match[2] as "s" | "m" | "h"];
  if (!Number.isSafeInteger(seconds) || seconds > MAX_DURATION_SECONDS) usage(`--${flag} is too long`);
  return seconds;
}

function leaseId(value: string | undefined): string {
  if (value === undefined) usage("--lease ID is required", `Use the ID your acquire returned. \`${CLI_NAME} lease status\` lists it beside your worktree and purpose.`);
  if (!/^[0-9a-f]{8}$/.test(value)) usage("A lease ID is 8 lowercase hex characters");
  return value;
}

function serial(value: string | undefined, flag = "--serial"): string {
  if (value === undefined) usage(`${flag} is required`);
  if (!/^emulator-\d+$/.test(value)) usage(`${flag} takes an emulator serial, for example emulator-5554`);
  return value;
}

/** One value given in several equivalent places, or undefined. */
function same(what: string, ...given: Array<string | undefined>): string | undefined {
  const values = [...new Set(given.filter((value) => value !== undefined))];
  if (values.length > 1) usage(`${what} was given twice with different values`);
  return values[0];
}

/** `hinted` names the command for `resultHint`. */
type Outcome = { data: unknown; hinted?: string; leased?: boolean };

async function main(): Promise<Outcome> {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    installed: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" }, json: { type: "boolean" },
    output: { type: "string" }, image: { type: "string" }, profile: { type: "string" },
    "storage-size": { type: "string" }, replace: { type: "boolean" },
    "accept-licenses": { type: "boolean" }, headless: { type: "boolean" }, "timeout-ms": { type: "string" },
    mode: { type: "string" }, lease: { type: "string" }, serial: { type: "string" }, device: { type: "string" },
    purpose: { type: "string" }, avd: { type: "string", multiple: true }, api: { type: "string" }, form: { type: "string" },
    playstore: { type: "boolean" }, port: { type: "string" }, ttl: { type: "string" }, wait: { type: "string" },
    "boot-timeout": { type: "string" }, window: { type: "boolean" }, audio: { type: "boolean" },
    "take-running": { type: "boolean" }, reclaim: { type: "boolean" }, owner: { type: "string" },
    phone: { type: "string" }, note: { type: "string" }, worktree: { type: "string" }, "owner-host": { type: "string" }, stop: { type: "boolean" }, "require-empty": { type: "boolean" },
  } });
  if (values.output !== undefined && values.output !== "json") usage("--output supports json; for example --output json list");
  if (values.version) {
    const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const support = leaseSupport();
    return { data: {
      name, version, protocolVersion: 1,
      capabilities: ["catalog.profiles", "catalog.images", "dhu", ...(support.supported ? ["lease"] : [])],
      ...(support.supported ? { leaseSchema: 2 } : {}),
      ...(support.root !== null ? { leaseRoot: support.root } : {}),
    } };
  }
  if (values.help) return { data: { commands, leaseCommands, output: "One JSON envelope on stdout; exit 0 success, 1 operation failure, 2 usage error" } };
  const [command, target, ...extra] = positionals;
  if (!Object.hasOwn(commands, command ?? "")) usage(`Unknown or missing command: ${command ?? ""}; use --help`);
  const config = getDefaultRuntimeConfig();
  if (command === "lease") {
    const sub = target === "list" ? "status" : target; // a common first guess
    return { data: await lease(config, sub, extra, values), hinted: `lease ${sub}` };
  }
  return { data: await ordinary(config, command, target, extra, values), hinted: command, leased: values.lease !== undefined };
}

async function ordinary(config: ReturnType<typeof getDefaultRuntimeConfig>, command: string, target: string, extra: string[], values: Values): Promise<unknown> {
  const str = (flag: string) => values[flag] as string | undefined;

  const needsTarget = !["list", "status", "profiles", "images", "dhu-status", "dhu-install"].includes(command);
  if (command === "stop") {
    if (target !== undefined && !/^emulator-\d+$/.test(target)) usage("stop takes the serial of a running emulator, not an AVD name", `\`${CLI_NAME} status\` shows the serial each AVD runs on.`);
    if (extra.length) usage(`Use ${commands.stop}`);
  } else if (extra.length || (needsTarget ? target === undefined || target.trim() === "" : target !== undefined)) usage(`Use ${commands[command as keyof typeof commands]}`);
  const allowed: Record<string, string[]> = {
    images: ["installed"],
    create: ["image", "profile", "storage-size", "replace", "accept-licenses"],
    download: ["accept-licenses"], start: ["mode", "headless", "lease"], stop: ["serial", "device", "lease"],
    wait: ["timeout-ms"], "dhu-start": ["lease"], storage: ["storage-size"],
  };
  for (const flag of Object.keys(values)) {
    if (!["json", "output", ...(allowed[command] ?? [])].includes(flag)) usage(`--${flag} is not valid for ${command}; use ${commands[command as keyof typeof commands]}`);
  }
  function required(flag: "image" | "profile" | "storage-size"): string {
    const value = str(flag);
    if (value === undefined || !value.trim()) usage(`--${flag} requires a nonblank value; use ${commands[command as keyof typeof commands]}`);
    return value;
  }
  switch (command) {
    case "dhu-status": return desktopHeadUnitStatus(config);
    case "dhu-install": return installDesktopHeadUnit(config);
    case "dhu-start": {
      const held = values.lease === undefined ? undefined : leaseId(values.lease);
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      try { return await runDesktopHeadUnit(config, target, controller.signal, { lease: held }); }
      finally { process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop); }
    }
    case "profiles": return { profiles: await listHardwareProfiles(config) };
    case "images": return { images: await listSystemImages(config, { installedOnly: !!values.installed }) };
    case "status": return { devices: await listRunningEmulators(config) };
    case "list": {
      const running = await listRunningEmulators(config);
      return { avds: await listConfiguredAvds(config, new Set(running.map((item) => item.avdName))) };
    }
    case "inspect": {
      const running = await listRunningEmulators(config);
      return inspectConfiguredAvd(target, new Set(running.map((item) => item.avdName)));
    }
    case "download":
      await ensureSystemImageInstalled(config, target, { acceptLicenses: !!values["accept-licenses"] });
      return { systemImage: target, installed: true };
    case "create":
      await createAvd(config, { name: target, systemImage: required("image"), deviceProfile: required("profile"),
        dataPartitionSize: required("storage-size"), replace: !!values.replace, acceptLicenses: !!values["accept-licenses"] });
      return inspectConfiguredAvd(target);
    case "start": {
      if (values.mode !== undefined && !["cold", "quick", "wipe"].includes(str("mode")!)) usage("--mode takes cold, quick or wipe");
      const started = await startEmulator(config, { name: target, mode: values.mode as StartMode | undefined, headless: !!values.headless,
        lease: values.lease === undefined ? undefined : leaseId(str("lease")) });
      return { avdName: started.avdName, serial: started.serial, booted: started.booted, started: started.started };
    }
    case "wait": {
      const timeout = str("timeout-ms");
      if (timeout !== undefined && (!/^[1-9]\d*$/.test(timeout) || !Number.isSafeInteger(Number(timeout)))) usage("--timeout-ms must be a positive integer, for example 180000");
      if (!/^emulator-\d+$/.test(target)) usage("wait requires an emulator serial, for example emulator-5554");
      await waitForBootCompletion(config, target, timeout === undefined ? undefined : Number(timeout));
      return { serial: target, booted: true };
    }
    case "stop":
      return stopEmulator(config, { serial: serial(same("The serial", target, str("serial"), str("device"))), lease: values.lease === undefined ? undefined : leaseId(str("lease")) });
    case "delete": await deleteAvd(config, target); return { avdName: target, deleted: true };
    case "storage": await setAvdDataPartitionSize(config, target, required("storage-size")); return { avdName: target, configured: true, resized: false };
    default: return usage("Use --help");
  }
}

type Values = Record<string, string | boolean | string[] | undefined>;

async function lease(config: ReturnType<typeof getDefaultRuntimeConfig>, sub: string | undefined, rest: string[], values: Values): Promise<unknown> {
  if (sub === undefined || !Object.hasOwn(leaseCommands, sub)) usage(`Unknown or missing lease command: ${sub ?? ""}; use one of ${Object.keys(leaseCommands).join(", ")}`);
  const shape = leaseCommands[sub as keyof typeof leaseCommands];
  const allowed: Record<string, string[]> = {
    status: [], acquire: ["purpose", "avd", "api", "form", "playstore", "port", "ttl", "wait", "boot-timeout", "window", "audio", "take-running", "reclaim", "owner", "worktree", "owner-host", "phone"],
    check: ["lease", "serial", "device", "avd"], renew: ["lease", "ttl"], restart: ["lease", "window", "audio", "boot-timeout"],
    release: ["lease", "stop"], recover: ["avd"], hold: ["phone", "note"], unhold: ["phone"], maintenance: ["require-empty"],
  };
  if (sub === "acquire" && values.device !== undefined) usage("lease acquire takes --avd NAME for an emulator or --phone SERIAL for a phone, not --device");
  for (const flag of Object.keys(values)) {
    if (!["json", "output", ...allowed[sub]].includes(flag)) usage(`--${flag} is not valid for lease ${sub}; use ${shape}`);
  }
  const byLease = ["check", "renew", "restart", "release"].includes(sub);
  if (sub === "acquire" && rest.length) usage("lease acquire takes no positional argument: name an AVD with --avd NAME or a phone with --phone SERIAL, and say what the task will do with --purpose P");
  if (byLease ? rest.length > 1 : rest.length !== (sub === "maintenance" ? 1 : 0)) usage(`Use ${shape}`);
  const avds = values.avd as string[] | undefined;
  const oneAvd = (): string | undefined => {
    if (avds !== undefined && avds.length > 1) usage(`--avd may be given once for lease ${sub}`);
    if (avds !== undefined && !avds[0].trim()) usage("--avd requires a nonblank AVD name");
    return avds?.[0];
  };
  const str = (flag: string) => values[flag] as string | undefined;
  // The lease ID may also be given as the one positional argument.
  const own = () => leaseId(same("The lease ID", rest[0], str("lease")));
  const nonblank = (flag: string): string => {
    const value = str(flag);
    if (value === undefined || !value.trim()) usage(`--${flag} requires a nonblank value; use ${shape}`);
    return value;
  };
  switch (sub) {
    case "status": return leaseStatus(config);
    case "acquire": {
      const purpose = str("purpose");
      if (purpose === undefined || !purpose.trim()) usage("--purpose is required: say what this task will do, for example --purpose \"checkout tests\"");
      const common = { purpose, ttlSeconds: duration("ttl", str("ttl")), waitSeconds: duration("wait", str("wait")), reclaim: !!values.reclaim,
        owner: { label: str("owner"), worktree: str("worktree"), host: str("owner-host") } };
      if (values.phone !== undefined) {
        const emulatorOnly = ["avd", "api", "form", "playstore", "port", "boot-timeout", "window", "audio", "take-running"].find((flag) => values[flag] !== undefined);
        if (emulatorOnly) usage(`--${emulatorOnly} does not apply to --phone`);
        return acquirePhoneLease(config, { ...common, phone: nonblank("phone") });
      }
      const avd = oneAvd();
      if (avd !== undefined && (values.api !== undefined || values.form !== undefined || values.playstore)) usage("--avd cannot be combined with --api, --form or --playstore");
      if ((values["take-running"] || values.reclaim) && avd === undefined) usage("--take-running requires --avd, and --reclaim requires --avd or --phone");
      let api: number | undefined;
      if (values.api !== undefined) {
        if (!/^[1-9]\d{0,2}$/.test(str("api")!)) usage("--api takes an API level, for example 35");
        api = Number(values.api);
      }
      if (values.form !== undefined && !FORMS.includes(values.form as typeof FORMS[number])) usage(`--form takes one of ${FORMS.join(", ")}`);
      let port: number | undefined;
      if (values.port !== undefined) {
        port = Number(values.port);
        if (!/^\d+$/.test(str("port")!) || port < 5554 || port > 5584 || port % 2 !== 0) usage("--port takes an even console port from 5554 to 5584");
      }
      return acquireLease(config, {
        ...common, avd, api, form: values.form as typeof FORMS[number] | undefined, playStore: values.playstore ? true : undefined, port,
        bootTimeoutSeconds: duration("boot-timeout", str("boot-timeout")),
        window: !!values.window, audio: !!values.audio, takeRunning: !!values["take-running"],
      });
    }
    case "check":
      if (avds?.some((name) => !name.trim())) usage("--avd requires a nonblank AVD name");
      {
        const wanted = same("The serial", str("serial"), str("device"));
        if (wanted !== undefined && !wanted.trim()) usage("--serial requires a nonblank value");
        return checkLease(config, { lease: own(), serial: wanted === undefined ? undefined : wanted, avds });
      }
    case "renew": return renewLease(config, { lease: own(), ttlSeconds: duration("ttl", str("ttl")) });
    case "restart":
      return restartLease(config, { lease: own(), window: !!values.window, audio: !!values.audio, bootTimeoutSeconds: duration("boot-timeout", str("boot-timeout")) });
    case "release": return releaseLease(config, { lease: own(), stop: !!values.stop });
    case "recover": {
      const avd = oneAvd();
      if (avd === undefined) usage("--avd NAME is required");
      return recoverLease(config, { avd });
    }
    case "hold": return holdPhone(config, { phone: nonblank("phone"), note: values.note === undefined ? undefined : nonblank("note") });
    case "unhold": return unholdPhone(config, { phone: nonblank("phone") });
    case "maintenance": {
      const action = rest[0];
      if (!["on", "off", "status"].includes(action)) usage(`Use ${shape}`);
      if (values["require-empty"] && action !== "on") usage("--require-empty applies to lease maintenance on");
      if (action === "status") return leaseMaintenanceStatus(config);
      return setLeaseMaintenance(config, action === "on", { requireEmpty: !!values["require-empty"] });
    }
    default: return usage(`Use ${shape}`);
  }
}

try {
  const { data, hinted, leased } = await main();
  const hint = hinted === undefined ? undefined : resultHint(hinted, data, { leased: !!leased, leases: hinted === "start" && leaseSupport().supported });
  console.log(JSON.stringify({ protocolVersion: 1, ok: true, data, ...(hint === undefined ? {} : { hint }) }));
} catch (error) {
  const value = error as { code?: string; message?: string; details?: unknown; hint?: string };
  const isUsage = value.code === "USAGE" || value.code?.startsWith("ERR_PARSE_ARGS");
  const hint = isUsage ? usageHint(process.argv.slice(2), value.hint) : errorHint(value);
  console.log(JSON.stringify({ protocolVersion: 1, ok: false, error: {
    code: isUsage ? "USAGE" : value.code ?? "EMULATOR_ERROR",
    message: value.message ?? String(error), ...(hint === undefined ? {} : { hint }), ...(value.details === undefined ? {} : { details: value.details }),
  } }));
  process.exitCode = isUsage ? 2 : 1;
}
