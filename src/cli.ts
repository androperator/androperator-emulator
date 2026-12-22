#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { getDefaultRuntimeConfig, listRunningEmulators, listConfiguredAvds, inspectConfiguredAvd,
  createAvd, deleteAvd, waitForBootCompletion, ensureSystemImageInstalled, setAvdDataPartitionSize,
  listHardwareProfiles, listSystemImages, desktopHeadUnitStatus, installDesktopHeadUnit, runDesktopHeadUnit,
  leaseSupport, leaseStatus, acquireLease, checkLease, renewLease, restartLease, releaseLease, recoverLease,
  setLeaseMaintenance, leaseMaintenanceStatus, startEmulator, stopEmulator, type StartMode } from "./index.js";

const commands = {
  "dhu-status": "dhu-status", "dhu-install": "dhu-install", "dhu-start": "dhu-start <serial>",
  profiles: "profiles", images: "images [--installed]",
  list: "list", inspect: "inspect <name>", status: "status",
  download: "download <system-image> [--accept-licenses]",
  create: "create <name> --image <system-image> --profile <hardware-profile> --storage-size <12G> [--replace] [--accept-licenses]",
  start: "start <name> [--mode cold|quick|wipe] [--headless] [--lease ID]", stop: "stop --serial <emulator-N> [--lease ID]",
  delete: "delete <name>", wait: "wait <serial> [--timeout-ms <180000>]", storage: "storage <name> --storage-size <12G>",
  lease: "lease status|acquire|check|renew|restart|release|recover|maintenance (see leaseCommands)",
};

const leaseCommands = {
  status: "lease status",
  acquire: "lease acquire --purpose P [--avd NAME | --api N --form F --playstore] [--port P] [--ttl D] [--wait D] [--boot-timeout D] [--window] [--audio] [--take-running] [--reclaim] [--owner L] [--worktree PATH] [--owner-host H]",
  check: "lease check --lease ID [--serial S] [--avd NAME ...]",
  renew: "lease renew --lease ID [--ttl D]",
  restart: "lease restart --lease ID [--window] [--audio] [--boot-timeout D]",
  release: "lease release --lease ID [--stop]",
  recover: "lease recover --avd NAME",
  maintenance: "lease maintenance on [--require-empty] | off | status",
};

function usage(message: string): never {
  throw { code: "USAGE", message, details: { commands, leaseCommands, example: "androperator-emulator inspect My_AVD" } };
}

const FORMS = ["phone", "fold", "tablet", "wear", "tv", "auto"] as const;
const MAX_DURATION_SECONDS = 10 * 365 * 24 * 3600;

/** `<n>[s|m|h]`, default unit minutes, `n` a non-negative integer. */
function duration(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const match = /^(\d+)([smh]?)$/.exec(value);
  if (!match) usage(`--${flag} takes <n>[s|m|h] (minutes by default), for example 30m or 90s`);
  const seconds = Number(match[1]) * ({ s: 1, m: 60, h: 3600, "": 60 } as const)[match[2] as "s" | "m" | "h" | ""];
  if (!Number.isSafeInteger(seconds) || seconds > MAX_DURATION_SECONDS) usage(`--${flag} is too long`);
  return seconds;
}

function leaseId(value: string | undefined): string {
  if (value === undefined) usage("--lease ID is required");
  if (!/^[0-9a-f]{8}$/.test(value)) usage("A lease ID is 8 lowercase hex characters");
  return value;
}

function serial(value: string | undefined, flag = "--serial"): string {
  if (value === undefined) usage(`${flag} is required`);
  if (!/^emulator-\d+$/.test(value)) usage(`${flag} takes an emulator serial, for example emulator-5554`);
  return value;
}

async function main(): Promise<unknown> {
  const { values, positionals } = parseArgs({ allowPositionals: true, strict: true, options: {
    installed: { type: "boolean" }, help: { type: "boolean", short: "h" }, version: { type: "boolean" }, json: { type: "boolean" },
    output: { type: "string" }, image: { type: "string" }, profile: { type: "string" },
    "storage-size": { type: "string" }, replace: { type: "boolean" },
    "accept-licenses": { type: "boolean" }, headless: { type: "boolean" }, "timeout-ms": { type: "string" },
    mode: { type: "string" }, lease: { type: "string" }, serial: { type: "string" },
    purpose: { type: "string" }, avd: { type: "string", multiple: true }, api: { type: "string" }, form: { type: "string" },
    playstore: { type: "boolean" }, port: { type: "string" }, ttl: { type: "string" }, wait: { type: "string" },
    "boot-timeout": { type: "string" }, window: { type: "boolean" }, audio: { type: "boolean" },
    "take-running": { type: "boolean" }, reclaim: { type: "boolean" }, owner: { type: "string" },
    worktree: { type: "string" }, "owner-host": { type: "string" }, stop: { type: "boolean" }, "require-empty": { type: "boolean" },
  } });
  if (values.output !== undefined && values.output !== "json") usage("--output supports json; for example --output json list");
  if (values.version) {
    const { name, version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    const support = leaseSupport();
    return {
      name, version, protocolVersion: 1,
      capabilities: ["catalog.profiles", "catalog.images", "dhu", ...(support.supported ? ["lease"] : [])],
      ...(support.supported ? { leaseSchema: 2 } : {}),
      ...(support.root !== null ? { leaseRoot: support.root } : {}),
    };
  }
  if (values.help) return { commands, leaseCommands, output: "One JSON envelope on stdout; exit 0 success, 1 operation failure, 2 usage error" };
  const [command, target, ...extra] = positionals;
  if (!Object.hasOwn(commands, command ?? "")) usage(`Unknown or missing command: ${command ?? ""}; use --help`);
  const config = getDefaultRuntimeConfig();
  if (command === "lease") return lease(config, target, extra, values);

  const needsTarget = !["list", "status", "profiles", "images", "dhu-status", "dhu-install", "stop"].includes(command);
  if (extra.length || (needsTarget ? target === undefined || target.trim() === "" : target !== undefined)) usage(`Use ${commands[command as keyof typeof commands]}`);
  const allowed: Record<string, string[]> = {
    images: ["installed"],
    create: ["image", "profile", "storage-size", "replace", "accept-licenses"],
    download: ["accept-licenses"], start: ["mode", "headless", "lease"], stop: ["serial", "lease"],
    wait: ["timeout-ms"], storage: ["storage-size"],
  };
  for (const flag of Object.keys(values)) {
    if (!["json", "output", ...(allowed[command] ?? [])].includes(flag)) usage(`--${flag} is not valid for ${command}; use ${commands[command as keyof typeof commands]}`);
  }
  function required(flag: "image" | "profile" | "storage-size"): string {
    const value = values[flag];
    if (value === undefined || !value.trim()) usage(`--${flag} requires a nonblank value; use ${commands[command as keyof typeof commands]}`);
    return value;
  }
  switch (command) {
    case "dhu-status": return desktopHeadUnitStatus(config);
    case "dhu-install": return installDesktopHeadUnit(config);
    case "dhu-start": {
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.on("SIGTERM", stop);
      process.on("SIGINT", stop);
      try { return await runDesktopHeadUnit(config, target, controller.signal); }
      finally { process.removeListener("SIGTERM", stop); process.removeListener("SIGINT", stop); }
    }
    case "profiles": return { profiles: await listHardwareProfiles(config) };
    case "images": return { images: await listSystemImages(config, { installedOnly: values.installed }) };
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
      await ensureSystemImageInstalled(config, target, { acceptLicenses: values["accept-licenses"] });
      return { systemImage: target, installed: true };
    case "create":
      await createAvd(config, { name: target, systemImage: required("image"), deviceProfile: required("profile"),
        dataPartitionSize: required("storage-size"), replace: values.replace, acceptLicenses: values["accept-licenses"] });
      return inspectConfiguredAvd(target);
    case "start": {
      if (values.mode !== undefined && !["cold", "quick", "wipe"].includes(values.mode)) usage("--mode takes cold, quick or wipe");
      const started = await startEmulator(config, { name: target, mode: values.mode as StartMode | undefined, headless: values.headless,
        lease: values.lease === undefined ? undefined : leaseId(values.lease) });
      return { avdName: started.avdName, serial: started.serial, booted: started.booted, started: started.started };
    }
    case "wait": {
      const timeout = values["timeout-ms"];
      if (timeout !== undefined && (!/^[1-9]\d*$/.test(timeout) || !Number.isSafeInteger(Number(timeout)))) usage("--timeout-ms must be a positive integer, for example 180000");
      if (!/^emulator-\d+$/.test(target)) usage("wait requires an emulator serial, for example emulator-5554");
      await waitForBootCompletion(config, target, timeout === undefined ? undefined : Number(timeout));
      return { serial: target, booted: true };
    }
    case "stop":
      return stopEmulator(config, { serial: serial(values.serial), lease: values.lease === undefined ? undefined : leaseId(values.lease) });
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
    status: [], acquire: ["purpose", "avd", "api", "form", "playstore", "port", "ttl", "wait", "boot-timeout", "window", "audio", "take-running", "reclaim", "owner", "worktree", "owner-host"],
    check: ["lease", "serial", "avd"], renew: ["lease", "ttl"], restart: ["lease", "window", "audio", "boot-timeout"],
    release: ["lease", "stop"], recover: ["avd"], maintenance: ["require-empty"],
  };
  for (const flag of Object.keys(values)) {
    if (!["json", "output", ...allowed[sub]].includes(flag)) usage(`--${flag} is not valid for lease ${sub}; use ${shape}`);
  }
  const positional = sub === "maintenance" ? 1 : 0;
  if (rest.length !== positional) usage(`Use ${shape}`);
  const avds = values.avd as string[] | undefined;
  const oneAvd = (): string | undefined => {
    if (avds !== undefined && avds.length > 1) usage(`--avd may be given once for lease ${sub}`);
    if (avds !== undefined && !avds[0].trim()) usage("--avd requires a nonblank AVD name");
    return avds?.[0];
  };
  const str = (flag: string) => values[flag] as string | undefined;
  switch (sub) {
    case "status": return leaseStatus(config);
    case "acquire": {
      const purpose = str("purpose");
      if (purpose === undefined || !purpose.trim()) usage("--purpose requires a nonblank value");
      const avd = oneAvd();
      if (avd !== undefined && (values.api !== undefined || values.form !== undefined || values.playstore)) usage("--avd cannot be combined with --api, --form or --playstore");
      if ((values["take-running"] || values.reclaim) && avd === undefined) usage("--take-running and --reclaim require --avd");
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
        purpose, avd, api, form: values.form as typeof FORMS[number] | undefined, playStore: values.playstore ? true : undefined, port,
        ttlSeconds: duration("ttl", str("ttl")), waitSeconds: duration("wait", str("wait")), bootTimeoutSeconds: duration("boot-timeout", str("boot-timeout")),
        window: !!values.window, audio: !!values.audio, takeRunning: !!values["take-running"], reclaim: !!values.reclaim,
        owner: { label: str("owner"), worktree: str("worktree"), host: str("owner-host") },
      });
    }
    case "check":
      if (avds?.some((name) => !name.trim())) usage("--avd requires a nonblank AVD name");
      return checkLease(config, { lease: leaseId(str("lease")), serial: values.serial === undefined ? undefined : serial(str("serial")), avds });
    case "renew": return renewLease(config, { lease: leaseId(str("lease")), ttlSeconds: duration("ttl", str("ttl")) });
    case "restart":
      return restartLease(config, { lease: leaseId(str("lease")), window: !!values.window, audio: !!values.audio, bootTimeoutSeconds: duration("boot-timeout", str("boot-timeout")) });
    case "release": return releaseLease(config, { lease: leaseId(str("lease")), stop: !!values.stop });
    case "recover": {
      const avd = oneAvd();
      if (avd === undefined) usage("--avd NAME is required");
      return recoverLease(config, { avd });
    }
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
  const data = await main();
  console.log(JSON.stringify({ protocolVersion: 1, ok: true, data }));
} catch (error) {
  const value = error as { code?: string; message?: string; details?: unknown };
  const isUsage = value.code === "USAGE" || value.code?.startsWith("ERR_PARSE_ARGS");
  console.log(JSON.stringify({ protocolVersion: 1, ok: false, error: {
    code: isUsage ? "USAGE" : value.code ?? "EMULATOR_ERROR",
    message: value.message ?? String(error), ...(value.details === undefined ? {} : { details: value.details }),
  } }));
  process.exitCode = isUsage ? 2 : 1;
}
