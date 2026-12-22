// Lease error codes, frozen by docs/lease-protocol.md. Errors are thrown as plain
// `{code, message, details?}` objects, like the rest of the package.

export const LEASE_ERROR_CODES = [
  "LEASE_UNSUPPORTED_PLATFORM",
  "LEASE_HELPER_UNAVAILABLE",
  "LEASE_STORE_ERROR",
  "LEASE_LOCK_TIMEOUT",
  "LEASE_MAINTENANCE",
  "LEASE_NO_MATCHING_AVD",
  "LEASE_NONE_AVAILABLE",
  "LEASE_HELD",
  "LEASE_RUNNING_UNLEASED",
  "LEASE_RESERVED",
  "LEASE_CORRUPT_RECORD",
  "LEASE_NOT_FOUND",
  "LEASE_NOT_READY",
  "LEASE_EXPIRED",
  "LEASE_ENDPOINT_MISMATCH",
  "LEASE_REMOTE_ENDPOINT",
  "LEASE_WRONG_DEVICE",
  "LEASE_MARKER_MISMATCH",
  "LEASE_REBOOTED",
  "LEASE_BOOT_UNCONFIRMED",
  "LEASE_MARKER_FAILED",
  "LEASE_HANDOFF_FAILED",
  "LEASE_COMMAND_TIMEOUT",
  "EMULATOR_UNKNOWN_AVD",
  "LEASE_NOT_GONE",
  "LEASE_PORT_BUSY",
  "LEASE_TARGET_CHANGED",
  "LEASE_OPTION_REFUSED",
  "LEASE_CONFLICTING_RECORDS",
  "LEASE_NOT_EMPTY",
  "PHONE_NOT_CONNECTED",
  "PHONE_UNIDENTIFIED",
  "PHONE_ON_HOLD",
] as const;

export type LeaseErrorCode = (typeof LEASE_ERROR_CODES)[number];
const PACKAGE_ERROR_CODES = ["ANDROID_SDK_TOOL_MISSING", "ANDROID_AVD_CREATE_FAILED", "ANDROID_AVD_ALREADY_EXISTS", "EMULATOR_NOT_FOUND", "EMULATOR_BOOT_TIMEOUT", "EMULATOR_START_FAILED", "EMULATOR_ALREADY_RUNNING",
  "EMULATOR_NOT_RUNNING", "ADB_QUERY_FAILED", "INVALID_ARGUMENT"] as const;
export type ErrorCode = LeaseErrorCode | (typeof PACKAGE_ERROR_CODES)[number];
const ERROR_CODES: ReadonlySet<string> = new Set([...LEASE_ERROR_CODES, ...PACKAGE_ERROR_CODES]);

export interface LeaseFailure {
  code: ErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

export function fail(code: ErrorCode, message: string, details?: Record<string, unknown>): never {
  throw details === undefined ? { code, message } : { code, message, details };
}

export function isFailure(error: unknown, code?: ErrorCode): error is LeaseFailure {
  // Only this package's codes: a Node system error (ECONNREFUSED, ENOENT) is not a lease failure.
  return typeof error === "object" && error !== null && ERROR_CODES.has((error as LeaseFailure).code)
    && typeof (error as LeaseFailure).message === "string" && (code === undefined || (error as LeaseFailure).code === code);
}
