import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { realpathSync, unlinkSync } from "node:fs";
import { discoverAvds, formFor, leaseAvdHome, sdkFilesConsistent } from "../lease/discovery.js";

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), "lease-avds-")); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function writeAvd(name: string, config: string, pointer?: string) {
  mkdirSync(join(home, `${name}.avd`));
  writeFileSync(join(home, `${name}.avd`, "config.ini"), config);
  writeFileSync(join(home, `${name}.ini`), pointer ?? `path=${join(home, `${name}.avd`)}\n`);
}

test("reads the ini pointer, API, form and Play Store, and resolves aliases to one directory", () => {
  writeAvd("Pixel", "image.sysdir.1=system-images/android-35/google_apis_playstore/arm64-v8a/\nhw.device.name=pixel_9\nPlayStore.enabled=true\n");
  symlinkSync(join(home, "Pixel.avd"), join(home, "Link.avd"));
  writeFileSync(join(home, "Alias.ini"), `path=${join(home, "Link.avd")}\n`);
  writeAvd("Watch", "image.sysdir.1=system-images/android-34/android-wear/arm64-v8a/\n");
  const avds = discoverAvds(home);
  const pixel = avds.find((a) => a.name === "Pixel")!;
  assert.deepEqual({ api: pixel.api, form: pixel.form, playStore: pixel.playStore }, { api: 35, form: "phone", playStore: true });
  assert.equal(avds.find((a) => a.name === "Alias")!.path, pixel.path);
  assert.equal(avds.find((a) => a.name === "Watch")!.form, "wear");
});

test("one directory spelled in two letter cases is one path", { skip: process.platform !== "darwin" }, () => {
  writeAvd("Pixel", "x=1\n");
  writeFileSync(join(home, "Alias.ini"), `path=${join(home.toUpperCase(), "pixel.AVD")}\n`);
  const avds = discoverAvds(home);
  assert.deepEqual(avds.map((avd) => avd.name), ["Alias", "Pixel"]);
  assert.equal(avds[0].path, avds[1].path);
  assert.equal(avds[1].path, join(leaseAvdHome({ ANDROID_AVD_HOME: home.toUpperCase() }), "Pixel.avd"));
});

test("an AVD home or AVD that cannot be read is an error, never an empty fleet", { skip: process.getuid?.() === 0 }, () => {
  assert.deepEqual(discoverAvds(join(home, "missing")), []);
  writeAvd("Pixel", "x=1\n");
  const unreadable = { code: "ADB_QUERY_FAILED" };
  for (const path of [home, join(home, "Pixel.ini"), join(home, "Pixel.avd"), join(home, "Pixel.avd", "config.ini")]) {
    chmodSync(path, 0o000);
    try {
      assert.throws(() => discoverAvds(home), unreadable, path);
    } finally {
      chmodSync(path, 0o755);
    }
  }
  assert.equal(discoverAvds(home).length, 1);
});

test("a moved AVD home is consistent through path.rel, as discovery reads it", () => {
  const moved = join(home, "avd");
  mkdirSync(join(moved, "Pixel.avd"), { recursive: true });
  writeFileSync(join(moved, "Pixel.avd", "config.ini"), "x=1\n");
  writeFileSync(join(moved, "Pixel.ini"), "path=/old/home/avd/Pixel.avd\npath.rel=avd/Pixel.avd\n");
  const [avd] = discoverAvds(moved);
  assert.equal(avd.name, "Pixel");
  for (const operation of ["delete", "replace"] as const) {
    assert.equal(sdkFilesConsistent({ operation, name: "Pixel", path: avd.path }, moved), true, operation);
  }
});

test("an AVD without a config is skipped", () => {
  writeFileSync(join(home, "Ghost.ini"), "path=/nowhere\n");
  assert.deepEqual(discoverAvds(home), []);
});

test("forms follow the Python reference", () => {
  assert.equal(formFor("pixel_fold", ""), "fold");
  assert.equal(formFor("Nexus_9", ""), "tablet");
  assert.equal(formFor(undefined, "android-tv"), "tv");
  assert.equal(formFor(undefined, "android-automotive"), "auto");
});

test("SDK file consistency", () => {
  const consistent = (operation: "create" | "replace" | "delete", name: string, path = join(home, `${name}.avd`)) => sdkFilesConsistent({ operation, name, path }, home);
  assert.equal(consistent("delete", "Gone"), true);
  writeAvd("Half", "x=1\n");
  rmSync(join(home, "Half.ini"));
  assert.equal(consistent("delete", "Half"), false);
  assert.equal(consistent("create", "Half"), false);
  // A create or replace that failed without leaving anything has nothing to reconcile.
  assert.equal(consistent("create", "Never"), true);
  assert.equal(consistent("replace", "Never"), true);
  writeFileSync(join(home, "Pointer.ini"), `path=${join(home, "Pointer.avd")}\n`);
  assert.equal(consistent("create", "Pointer"), false);
  // The AVD's directory is the record's, which need not be the default one: interrupted
  // after the .ini went but before the directory did, nothing is settled.
  const elsewhere = join(home, "elsewhere", "Moved.avd");
  mkdirSync(elsewhere, { recursive: true });
  assert.equal(consistent("delete", "Moved", elsewhere), false);
  assert.equal(consistent("replace", "Moved", elsewhere), false);
  rmSync(elsewhere, { recursive: true });
  assert.equal(consistent("delete", "Moved", elsewhere), true);
  assert.equal(consistent("replace", "Moved", elsewhere), true);
  // A finished replace may have moved the AVD to the default directory.
  writeAvd("Moved", "x=1\n");
  assert.equal(consistent("replace", "Moved", elsewhere), true);
  writeAvd("Whole", "x=1\n");
  assert.equal(consistent("create", "Whole"), true);
});

test("the AVD home resolves symlinks, so it compares equal to discovered directories", () => {
  const link = `${home}-link`;
  symlinkSync(home, link);
  try {
    assert.equal(leaseAvdHome({ ANDROID_AVD_HOME: link }), realpathSync(home));
  } finally {
    unlinkSync(link);
  }
});
