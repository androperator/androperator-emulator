// The package's public surface. Every lifecycle mutation here is guarded: on macOS on
// Apple silicon it runs through the lease engine; elsewhere it runs unleased. Raw
// launch, AVD mutation and emulator stop are not exported; scripts/public-exports.json
// lists every export and the release check compares the packed library against it.
export * from "./types.js";
export * from "./errors.js";
export * from "./runtimeConfig.js";
export * from "./processRunner.js";
export { isAndroidSdkToolAvailable, type AndroidSdkTool } from "./hostToolClient.js";
export * from "./hostRequirements.js";
export * from "./configuredAvds.js";
export * from "./runningEmulators.js";
export {
  normalizeEmulatorDataPartitionSize, setAvdDataPartitionSize, isSystemImageInstalled, acceptAndroidSdkLicenses,
  ensureSystemImageInstalled, createAvd, deleteAvd, waitForEmulatorRegistration, waitForBootCompletion,
} from "./lifecycle.js";
export {
  leaseSupport, leaseStatus, acquireLease, acquirePhoneLease, holdPhone, unholdPhone, checkLease, renewLease, restartLease, releaseLease, recoverLease,
  setLeaseMaintenance, leaseMaintenanceStatus, startEmulator, stopEmulator, pinTarget, writeDeviceSetting,
  type LeaseSupport, type LeaseAcquireRequest, type PhoneLeaseAcquireRequest, type StartMode, type StartEmulatorRequest, type StartEmulatorResult,
  type EmulatorHandle, type PinnedTarget,
} from "./leaseApi.js";
export * from "./validation.js";
export { errorHint } from "./hints.js";
export * from "./catalog.js";
export * from "./desktopHeadUnit.js";
