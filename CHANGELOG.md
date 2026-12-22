# Changelog

## [0.4.1] - 2026-12-23

These changes apply to macOS on Apple silicon.

- Recognize an emulator whose window name was customized with
  `@androperator/emulator-macos-tweaks`. 0.4.0 never matched it to its launch, so the start
  timed out and the emulator stayed blocked.
- Report an emulator that exits while it starts within seconds, as `EMULATOR_START_FAILED`
  with `details.exited` and the path of its log. 0.4.0 waited for the whole boot timeout, and
  a leased start then failed with `EMULATOR_BOOT_TIMEOUT`.
- Set `details.recover` whenever only `lease recover` can clear what a failed start left.
- `lease check` returns `bootId`, so a long run can tell that its emulator restarted.

## [0.4.0] - 2026-12-22

- **Breaking:** `stop <name>` is now `stop --serial emulator-N`.
- **Breaking:** `start` on an emulator that is already running succeeds with
  `started: false`. It used to fail with `EMULATOR_ALREADY_RUNNING`.
- **Breaking:** On macOS on Apple silicon, commands that create, start, stop, change or
  delete an emulator refuse one that another task has leased, and need the native lease
  helper that this package includes. `storage` also refuses an emulator that is running.
  `dhu-start` needs the helper too, and refuses a phone that is leased or on hold.
- **Breaking:** Remove `startAvd`, `stopAvd` and `runAndroidSdkTool` from the library. Use
  `startEmulator` and `stopEmulator`; change device settings with `pinTarget` and
  `writeDeviceSetting`. `setAvdDataPartitionSize` takes the runtime configuration first.
- **Breaking:** On macOS on Apple silicon, a runtime configuration with its own `runner`
  or `adb` must set `adbEndpoint` before it can change an emulator or run the Desktop
  Head Unit.
- Add leases, so that parallel agents never share an emulator: `lease acquire`, `check`,
  `renew`, `restart`, `release`, `recover`, `status` and `maintenance`.
- Lease a physical phone by its serial with `lease acquire --phone`. A phone's owner can
  take it back at any time with `lease hold`.
- Errors and results carry a `hint` with the next safe step for an agent.

## [0.3.0] - 2026-10-14

- Add Android Auto Desktop Head Unit status, installation and device-specific
  sessions through library APIs and JSON `dhu-status`, `dhu-install` and
  `dhu-start <serial>` commands. Advertise the `dhu` capability.
- Allocate a separate ADB tunnel for each DHU session and remove it on exit,
  launch failure or interruption without replacing existing forwards.
- Document Android Auto setup and strengthen release version and published
  installation verification.

## [0.2.0] - 2026-10-10

- Add hardware-profile and system-image catalogs through library APIs and JSON
  `profiles` / `images [--installed]` commands, with capability discovery.
- Bundle an Android emulator creation skill with the npm package.
- Add automatic Homebrew distribution through the Androperator tap.

## [0.1.1]

- Update installation documentation for the published scoped package.
- First release through GitHub Actions using npm Trusted Publishing.

## [0.1.0]

- Initial public release of the Android emulator lifecycle library and JSON CLI.
