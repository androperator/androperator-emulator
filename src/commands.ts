// The command shapes the CLI accepts, shown by `--help` and usage errors and checked
// against the commands that hints name.

export const CLI_NAME = "androperator-emulator";

export const commands = {
  "dhu-status": "dhu-status", "dhu-install": "dhu-install", "dhu-start": "dhu-start <serial> [--lease ID]",
  profiles: "profiles", images: "images [--installed]",
  list: "list", inspect: "inspect <name>", status: "status",
  download: "download <system-image> [--accept-licenses]",
  create: "create <name> --image <system-image> --profile <hardware-profile> --storage-size <12G> [--replace] [--accept-licenses]",
  start: "start <name> [--mode cold|quick|wipe] [--headless] [--lease ID]", stop: "stop --serial <emulator-N> [--lease ID]",
  delete: "delete <name>", wait: "wait <serial> [--timeout-ms <180000>]", storage: "storage <name> --storage-size <12G>",
  lease: "lease status|acquire|check|renew|restart|release|recover|hold|unhold|maintenance (see leaseCommands)",
};

export const leaseCommands = {
  status: "lease status",
  acquire: "lease acquire --purpose P [--avd NAME | --api N --form F --playstore] [--port P] [--ttl D] [--wait D] [--boot-timeout D] [--window] [--audio] [--take-running] [--reclaim] [--owner L] [--worktree PATH] [--owner-host H]; or for a phone: lease acquire --phone SERIAL --purpose P [--ttl D] [--wait D] [--reclaim] [--owner L] [--worktree PATH] [--owner-host H]",
  check: "lease check --lease ID [--serial S] [--avd NAME ...]",
  renew: "lease renew --lease ID [--ttl D]",
  restart: "lease restart --lease ID [--window] [--audio] [--boot-timeout D]",
  release: "lease release --lease ID [--stop]",
  recover: "lease recover --avd NAME",
  hold: "lease hold --phone SERIAL [--note N]",
  unhold: "lease unhold --phone SERIAL (only when the phone's owner asks)",
  maintenance: "lease maintenance on [--require-empty] | off | status",
};
