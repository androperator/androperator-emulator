// The absolute path of an SDK tool. Configurations may name a tool that is only on PATH
// (`emulator`, `avdmanager`), but the lease helper executes absolute paths only.
import { accessSync, constants, statSync } from "node:fs";
import { delimiter, isAbsolute, join, resolve } from "node:path";
import { fail } from "./errors.js";

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function requireExecutable(tool: string): string {
  const candidates = isAbsolute(tool) || tool.includes("/")
    ? [resolve(tool)]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => resolve(join(dir, tool)));
  return candidates.find(executable) ?? fail("ANDROID_SDK_TOOL_MISSING", `Android SDK tool not found: ${tool}`, { tool });
}
