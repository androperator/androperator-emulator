import { test } from "node:test";
import assert from "node:assert/strict";
import { mountIsLocal } from "../lease/store.js";

const mounts = [
  "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
  "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse, protect)",
  "server:/export/home on /Users/net (nfs, nodev, nosuid, mounted by someone)",
  "//guest@nas/share on /Volumes/share (smbfs, nodev, nosuid, mounted by someone)",
].join("\n");

test("a lease root is local only when its innermost mount carries the local flag", () => {
  assert.equal(mountIsLocal(mounts, "/System/Volumes/Data/Users/me/.androperator/emulators"), true);
  assert.equal(mountIsLocal(mounts, "/Users/net/me/.androperator/emulators"), false);
  assert.equal(mountIsLocal(mounts, "/Volumes/share/emulators"), false);
  assert.equal(mountIsLocal(mounts, "/Volumes/sharex/emulators"), true);
  assert.equal(mountIsLocal("", "/anything"), false);
});
