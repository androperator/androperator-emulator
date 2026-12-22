// AVD names on macOS: APFS is case-insensitive by default, and the emulator finds
// `Pixel.ini` for `-avd pixel`, so names that differ only in case are one name.
import type { AvdInfo } from "./host.js";

export function nameKey(name: string): string {
  return name.toLowerCase();
}

export function sameName(a: string, b: string): boolean {
  return nameKey(a) === nameKey(b);
}

export function findAvd(avds: AvdInfo[], name: string): AvdInfo | undefined {
  return avds.find((avd) => sameName(avd.name, name));
}
