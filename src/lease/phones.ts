// Leases and holds on physical devices (docs/lease-states.md, "Phones"). A phone is known
// by its hardware serial (`ro.serialno`), so USB and Wi-Fi are one phone. Phones are only
// ever read, with a few getprop-style commands, and never while the fleet lock is held:
// find the phone first, then decide and write in one lock section.
import { iso, leaseStaleReason } from "./core.js";
import { fail, isFailure, type LeaseFailure } from "./errors.js";
import type { LeaseHost } from "./host.js";
import { PHONE_SERIAL, type Owner, type PhoneHoldRecord, type PhoneLeaseRecord } from "./records.js";
import type { LeaseStore, StoredPhone } from "./store.js";

const PROBE = "getprop ro.serialno; getprop ro.product.model; getprop ro.kernel.qemu; getprop ro.boot.qemu; cat /proc/sys/kernel/random/boot_id";
const PROBE_TIMEOUT_MS = 5_000;
const RETRY_MS = 10_000;

export interface PhoneAcquireRequest {
  /** The hardware serial, or any name `adb devices` shows for the phone now. */
  phone: string;
  purpose: string;
  ttlSeconds?: number;
  waitSeconds?: number;
  reclaim?: boolean;
  owner?: Partial<Owner>;
}

/** One name ADB lists for a device that is not a local emulator. */
type Transport = { serial: string } & (
  | { kind: "phone"; phone: string; model: string | null; bootId: string | null }
  | { kind: "emulator" }
  | { kind: "unreadable"; reason: string }
);

interface ConnectedPhone {
  phone: string;
  model: string | null;
  /** The `adb -s` name to use. */
  serial: string;
  transports: string[];
}

export class PhoneLeases {
  constructor(private readonly host: LeaseHost, private readonly store: LeaseStore) {}

  // --- finding a phone (never under the lock) -------------------------------

  /** Every connected device but `emulator-<port>`, or only the one named. */
  private async transports(only?: string): Promise<Transport[]> {
    let devices;
    try {
      devices = await this.host.adbDevices();
    } catch (error) {
      fail("ADB_QUERY_FAILED", `adb devices failed: ${(error as Error).message}`);
    }
    // One unresponsive phone neither delays the others nor hides them.
    return Promise.all(devices.filter(({ serial }) => (only === undefined || serial === only) && !/^emulator-\d+$/.test(serial)).map(async ({ serial, state }): Promise<Transport> => {
      if (state !== "device") return { serial, kind: "unreadable", reason: state };
      try {
        const { stdout } = await this.host.shell(serial, PROBE, PROBE_TIMEOUT_MS);
        const [phone = "", model = "", kernelQemu, bootQemu, bootId = ""] = stdout.split("\n").map((line) => line.trim());
        // Phones may define these properties as 0.
        if (kernelQemu === "1" || bootQemu === "1") return { serial, kind: "emulator" };
        return { serial, kind: "phone", phone, model: model || null, bootId: bootId || null };
      } catch (error) {
        return { serial, kind: "unreadable", reason: (error as Error).message };
      }
    }));
  }

  /** The phone with this hardware serial, from its transports. */
  private connected(all: Transport[], phone: string, named?: string): ConnectedPhone {
    const own = all.filter((t) => t.kind === "phone" && t.phone === phone) as Array<Transport & { kind: "phone" }>;
    if (own.length === 0) {
      const unreadable = all.flatMap((t) => (t.kind === "unreadable" ? [{ serial: t.serial, reason: t.reason }] : []));
      fail("PHONE_NOT_CONNECTED", `No connected phone answers as ${phone}`, { phone, unreadable });
    }
    const transports = own.map((t) => t.serial).sort();
    if (!PHONE_SERIAL.test(phone)) fail("PHONE_UNIDENTIFIED", `The phone on ${transports[0]} reports no usable hardware serial`, { transports });
    // Some devices share a factory serial: one phone on two transports has one boot ID.
    if (own.length > 1 && (own.some((t) => t.bootId === null) || new Set(own.map((t) => t.bootId)).size > 1)) {
      fail("PHONE_UNIDENTIFIED", `${transports.join(" and ")} report the same hardware serial but are not confirmed to be one phone`, { phone, transports });
    }
    const serial = [named, phone].find((name) => name !== undefined && transports.includes(name)) ?? transports[0];
    return { phone, model: own[0].model, serial, transports };
  }

  private refuseUnreadable({ serial, reason }: { serial: string; reason: string }): never {
    return fail("PHONE_NOT_CONNECTED", `${serial} cannot be read: ${reason}`, { unreadable: [{ serial, reason }] });
  }

  /** The connected phone a caller names, by hardware serial or by any ADB name. */
  private async resolve(name: string): Promise<ConnectedPhone> {
    if (/^emulator-\d+$/.test(name)) fail("INVALID_ARGUMENT", `${name} is an emulator; lease its AVD instead`, { serial: name });
    const all = await this.transports();
    const listed = all.find((t) => t.serial === name);
    if (listed?.kind === "emulator") fail("INVALID_ARGUMENT", `${name} is an emulator; lease its AVD instead`, { serial: name });
    const matches = new Set(all.flatMap((t) => (t.kind === "phone" && (t.serial === name || t.phone === name) ? [t.phone] : [])));
    // A phone's USB name is also its hardware serial: a bad cable must not hide it on Wi-Fi.
    if (matches.size === 0 && listed?.kind === "unreadable") this.refuseUnreadable(listed);
    if (matches.size > 1) fail("PHONE_UNIDENTIFIED", `${name} names more than one connected phone`, { phones: [...matches] });
    return this.connected(all, [...matches][0] ?? name, name);
  }

  // --- records (always under the lock, except idOf) -------------------------

  private section<T>(body: () => T, options: { exempt?: boolean } = {}): Promise<T> {
    return this.host.withLock(async () => {
      if (!options.exempt && this.store.maintenance()) fail("LEASE_MAINTENANCE", "Lease maintenance is on");
      return body();
    });
  }

  private recordOf(phone: string): StoredPhone | undefined {
    const { records, corrupt } = this.store.readPhones();
    const bad = corrupt.find((c) => c.name === phone);
    if (bad) fail("LEASE_CORRUPT_RECORD", `Corrupt phone record: ${bad.reason}`, { file: bad.file });
    return records.find((r) => r.record.phone === phone);
  }

  /** Whether this ID is, or was until a hold ended it, a phone lease. Decides only where a
   *  request goes: every operation reads the record again under the lock. */
  knows(lease: string): boolean {
    return this.phoneOf(lease) !== undefined;
  }

  /** The hardware serial of the phone this ID leases, or leased until a hold ended it. */
  phoneOf(lease: string): string | undefined {
    return this.store.readPhones().records.find(({ record: r }) => (r.kind === "phone" ? r.id : r.endedLease) === lease)?.record.phone;
  }

  private leaseOf(lease: string): PhoneLeaseRecord {
    for (const { record } of this.store.readPhones().records) {
      if (record.kind === "phone" && record.id === lease) return record;
      if (record.kind === "hold" && record.endedLease === lease) this.refuseHeld(record);
    }
    return fail("LEASE_NOT_FOUND", `No lease ${lease}`, { lease });
  }

  private refuseHeld(hold: PhoneHoldRecord): never {
    return fail("PHONE_ON_HOLD", `${hold.model ?? "Phone"} ${hold.phone} is on hold; only its owner may end the hold`,
      { phone: hold.phone, note: hold.note, since: hold.createdAt, endedLease: hold.endedLease });
  }

  private holder(record: PhoneLeaseRecord) {
    return { lease: record.id, owner: record.owner, purpose: record.purpose, ...this.expiry(record), staleReason: leaseStaleReason(this.host, record) };
  }

  private expiry(record: PhoneLeaseRecord) {
    return { expiresAt: record.expiresAt, expiresInSeconds: Math.floor((Date.parse(record.expiresAt) - this.host.now()) / 1000) };
  }

  // --- operations -----------------------------------------------------------

  /** The lease a new one would replace (null for none), or the reason to wait. */
  private available(phone: string, reclaim: boolean): { retry: LeaseFailure } | { replaces: string | null } {
    const record = this.recordOf(phone)?.record;
    if (!record) return { replaces: null };
    if (record.kind === "hold") this.refuseHeld(record);
    const stale = leaseStaleReason(this.host, record);
    if (stale !== null && reclaim) return { replaces: record.id };
    const message = stale === null ? `${phone} is leased` : `${phone} has a stale lease (${stale})`;
    return { retry: { code: "LEASE_HELD", message, details: { phone, holder: this.holder(record), retryable: true } } };
  }

  async acquire(request: PhoneAcquireRequest) {
    const deadline = this.host.now() + (request.waitSeconds ?? 0) * 1000;
    const { phone } = await this.resolve(request.phone);
    for (;;) {
      // While another lease holds the phone, waiting only reads the record: a test running
      // on it is not disturbed. The phone may disconnect and return meanwhile.
      const outcome = await this.section(() => this.available(phone, !!request.reclaim));
      let retry: LeaseFailure;
      if ("retry" in outcome) retry = outcome.retry;
      else {
        try {
          const found = this.connected(await this.transports(), phone, request.phone);
          const claimed = await this.section(() => {
            const now = this.available(phone, !!request.reclaim);
            if ("retry" in now) return now;
            const at = this.host.now();
            const record: PhoneLeaseRecord = {
              schema: 2, kind: "phone", id: this.host.randomHex(), phone, model: found.model,
              owner: { label: request.owner?.label ?? null, worktree: request.owner?.worktree ?? null, host: request.owner?.host ?? this.host.thisHost() },
              purpose: request.purpose, acquiredAt: iso(at), expiresAt: iso(at + (request.ttlSeconds ?? 3600) * 1000),
            };
            this.store.writePhone(record);
            return { record, reclaimed: now.replaces };
          });
          if ("record" in claimed) return { lease: claimed.record.id, ...found, ...this.expiry(claimed.record), reclaimed: claimed.reclaimed };
          retry = claimed.retry;
        } catch (error) {
          if (!isFailure(error, "PHONE_NOT_CONNECTED")) throw error;
          retry = error;
        }
      }
      if (this.host.now() >= deadline) throw retry;
      await this.host.sleep(RETRY_MS);
    }
  }

  /** Refuses a package command that uses the device on this ADB name while the phone is on
   *  hold, or leased and `lease` is not that lease. */
  async permit(serial: string, lease?: string): Promise<void> {
    const [device] = await this.transports(serial);
    if (!device) fail("PHONE_NOT_CONNECTED", `${serial} is not connected`, { unreadable: [] });
    if (device.kind === "unreadable") this.refuseUnreadable(device);
    await this.section(() => {
      const record = device.kind === "phone" ? this.recordOf(device.phone)?.record : undefined;
      if (record?.kind === "hold") this.refuseHeld(record);
      if (lease !== undefined) {
        const emulator = this.store.read().records.find((r) => r.record.kind === "lease" && r.record.id === lease)?.record;
        if (emulator && "serial" in emulator) fail("LEASE_WRONG_DEVICE", `Lease ${lease} holds ${emulator.avd}, not the device on ${serial}`, { lease, avd: emulator.avd, serial: emulator.serial });
        const held = this.live(lease);
        if (held.id !== record?.id) fail("LEASE_WRONG_DEVICE", `Lease ${lease} holds ${held.phone}, which is not on ${serial}`, { lease, phone: held.phone });
      } else if (device.kind === "phone") {
        const outcome = this.available(device.phone, false);
        if ("retry" in outcome) throw outcome.retry;
      }
    }, { exempt: true });
  }

  /** The lease is live, and the returned `serial` just reached that phone. */
  async check(request: { lease: string; serial?: string; avds?: string[] }) {
    const { phone } = await this.section(() => this.live(request.lease), { exempt: true });
    if (request.avds?.length) fail("LEASE_WRONG_DEVICE", `Lease ${request.lease} holds a phone, not an AVD`, { lease: request.lease, phone });
    const found = this.connected(await this.transports(), phone, request.serial);
    if (request.serial !== undefined && !found.transports.includes(request.serial)) {
      fail("LEASE_WRONG_DEVICE", `Lease ${request.lease} holds ${phone}, which is not on ${request.serial}`, { lease: request.lease, phone, transports: found.transports });
    }
    // Reading the phone took time: the answer rests on the record as it is now.
    const record = await this.section(() => this.live(request.lease), { exempt: true });
    return { lease: record.id, ...found, ...this.expiry(record) };
  }

  private live(lease: string): PhoneLeaseRecord {
    const record = this.leaseOf(lease);
    if (Date.parse(record.expiresAt) <= this.host.now()) fail("LEASE_EXPIRED", `Lease ${lease} expired; renew it`, { lease, phone: record.phone });
    return record;
  }

  async renew(request: { lease: string; ttlSeconds?: number }) {
    return this.section(() => {
      const record = this.leaseOf(request.lease);
      const next = { ...record, expiresAt: iso(this.host.now() + (request.ttlSeconds ?? 3600) * 1000) };
      this.store.writePhone(next);
      return { lease: next.id, phone: next.phone, ...this.expiry(next) };
    }, { exempt: true });
  }

  async release(request: { lease: string; stop?: boolean }) {
    return this.section(() => {
      const { phone } = this.leaseOf(request.lease);
      if (request.stop) fail("LEASE_WRONG_DEVICE", `Lease ${request.lease} holds a phone; leases never stop phones`, { lease: request.lease, phone });
      this.store.removePhone(phone);
      return { released: request.lease, phone };
    }, { exempt: true });
  }

  /** The recorded phone a hold command names, else the connected one. */
  private async recordedOrConnected(name: string): Promise<{ phone: string; model: string | null }> {
    const stored = await this.section(() => this.recordOf(name)?.record, { exempt: true });
    return stored ?? this.resolve(name);
  }

  /** Keeps every lease off the phone until `unhold`, ending the current one at once. */
  async hold(request: { phone: string; note?: string }) {
    const { phone, model } = await this.recordedOrConnected(request.phone);
    return this.section(() => {
      const current = this.recordOf(phone)?.record;
      const ended = current?.kind === "phone" ? this.holder(current) : null;
      const before = current?.kind === "hold" ? current : null;
      const hold: PhoneHoldRecord = {
        schema: 2, kind: "hold", phone, model: model ?? before?.model ?? null, note: request.note ?? before?.note ?? null,
        createdAt: before?.createdAt ?? iso(this.host.now()), endedLease: ended?.lease ?? before?.endedLease ?? null,
      };
      this.store.writePhone(hold);
      return { phone, model: hold.model, note: hold.note, since: hold.createdAt, ended };
    }, { exempt: true });
  }

  /** `removed` is false when the phone was not on hold; a lease is never touched. */
  async unhold(request: { phone: string }) {
    const { phone } = await this.recordedOrConnected(request.phone);
    return this.section(() => {
      const removed = this.recordOf(phone)?.record.kind === "hold";
      if (removed) this.store.removePhone(phone);
      return { phone, removed };
    }, { exempt: true });
  }

  /** Every recorded or connected phone, and connected devices that cannot be identified. */
  async status() {
    const all = await this.transports();
    return this.section(() => {
      const { records, corrupt } = this.store.readPhones();
      const names = new Set([...records.map((r) => r.record.phone), ...corrupt.map((c) => c.name), ...all.flatMap((t) => (t.kind === "phone" ? [t.phone] : []))]);
      const unidentified = all.flatMap((t) => (t.kind === "unreadable" ? [{ serial: t.serial, reason: t.reason }] : []));
      const phones = [];
      for (const phone of [...names].sort()) {
        const stored = records.find((r) => r.record.phone === phone);
        const bad = corrupt.find((c) => c.name === phone);
        let found: ConnectedPhone | null = null;
        try {
          found = this.connected(all, phone);
        } catch (error) {
          if (!isFailure(error)) throw error;
          if (error.code === "PHONE_UNIDENTIFIED") {
            for (const serial of error.details!.transports as string[]) unidentified.push({ serial, reason: error.message });
            if (!stored && !bad) continue;
          }
        }
        const record = stored?.record;
        const lease = record?.kind === "phone" ? this.holder(record) : null;
        phones.push({
          phone, model: found?.model ?? record?.model ?? null, serial: found?.serial ?? null, transports: found?.transports ?? [],
          state: bad ? "corrupt" : record?.kind === "hold" ? "hold" : lease ? (lease.staleReason ? "stale" : "leased") : "free",
          holder: lease, hold: record?.kind === "hold" ? { note: record.note, since: record.createdAt, endedLease: record.endedLease } : null,
          recordFile: stored?.file ?? bad?.file ?? null,
        });
      }
      return { phones, unidentified };
    }, { exempt: true });
  }

  /** Files that keep the fleet from being empty: a hold protects a phone, it does not use it. */
  inUse(): string[] {
    const { records, corrupt } = this.store.readPhones();
    return [...records.filter((r) => r.record.kind === "phone").map((r) => r.file), ...corrupt.map((c) => c.file)];
  }
}
