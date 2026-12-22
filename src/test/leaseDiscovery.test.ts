import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, symlinkSync } from "node:fs";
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
  assert.equal(sdkFilesConsistent({ operation: "delete", name: "Gone" }, home), true);
  writeAvd("Half", "x=1\n");
  rmSync(join(home, "Half.ini"));
  assert.equal(sdkFilesConsistent({ operation: "delete", name: "Half" }, home), false);
  assert.equal(sdkFilesConsistent({ operation: "create", name: "Half" }, home), false);
  // A create or replace that failed without leaving anything has nothing to reconcile.
  assert.equal(sdkFilesConsistent({ operation: "create", name: "Never" }, home), true);
  assert.equal(sdkFilesConsistent({ operation: "replace", name: "Never" }, home), true);
  writeFileSync(join(home, "Pointer.ini"), `path=${join(home, "Pointer.avd")}\n`);
  assert.equal(sdkFilesConsistent({ operation: "create", name: "Pointer" }, home), false);
  writeAvd("Whole", "x=1\n");
  assert.equal(sdkFilesConsistent({ operation: "create", name: "Whole" }, home), true);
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
