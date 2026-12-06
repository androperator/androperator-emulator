// A parent process for lease-helper tests to SIGKILL at a chosen step.
//
//   node leaseHelperDriver.js HELPER LOCK_PATH MODE [TIMEOUT_MS] [-- PROGRAM ARGS...]
//
// Each mode prints one JSON line once it reaches its step, then waits to be killed.
import { closeSync, openSync } from "node:fs";
import { runLock, startHandoff } from "./leaseHelperProcess.js";

const [helper, lockPath, mode, ...rest] = process.argv.slice(2);
const separator = rest.indexOf("--");
const options = separator < 0 ? rest : rest.slice(0, separator);
const program = separator < 0 ? [] : rest.slice(separator + 1);
const say = (value: unknown) => process.stdout.write(`${JSON.stringify(value)}\n`);
const waitForever = () => setInterval(() => undefined, 1 << 30);

const fd = openSync(lockPath, "r+");
const acquire = async () => {
  const result = await runLock(helper, fd, 5_000).done;
  if (result.output?.ok !== true) throw new Error(`Driver could not lock: ${JSON.stringify(result)}`);
};

switch (mode) {
  case "hold-lock":
    await acquire();
    say({ held: true });
    break;
  case "contend":
    say({ helperPid: runLock(helper, fd, Number(options[0])).pid });
    break;
  case "launch-pending":
  case "launch-grant": {
    await acquire();
    const launch = startHandoff(helper, "launch", fd, program, { programStdout: "ignore" });
    const report = await launch.report.next();
    if (mode === "launch-grant") launch.grant();
    say({ report });
    break;
  }
  case "hold": {
    await acquire();
    const hold = startHandoff(helper, "hold", fd, program, { programStdout: "ignore" });
    const helperIdentity = await hold.report.next();
    const childIdentity = await hold.report.next();
    hold.grant();
    closeSync(fd);
    say({ helper: helperIdentity, child: childIdentity });
    break;
  }
  default:
    throw new Error(`Unknown mode ${mode}`);
}
waitForever();
