import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import type { BridgeState, DeviceStore, PairedDevice, PairRequest } from "./deviceStore.js";
import type { RejectReason } from "./protocol.js";

export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS_PER_CODE = 5;
export const MAX_GLOBAL_FAILURES_PER_HOUR = 20;
/** At most this many Apple TVs can wait for approval at a time; the oldest drops out. */
export const MAX_PENDING_PAIR_REQUESTS = 3;
const HOUR_MS = 60 * 60 * 1000;

export type Clock = () => number;

export interface PairingCode {
  code: string;
  expiresAt: string;
}

export type PairRequestResult =
  | { ok: true; id: string; code: string; expiresAt: string }
  | { ok: false; reason: Extract<RejectReason, "rate_limited"> };

export type ApproveResult =
  | { ok: true; deviceName: string }
  | { ok: false; reason: Extract<RejectReason, "invalid_code" | "rate_limited"> };

export type PairRequestStatus =
  | { status: "pending" }
  | { status: "approved"; token: string; device: PairedDevice }
  | { status: "gone" };

export interface PendingApproval {
  deviceName: string;
  platform: string | null;
  expiresAt: string;
}

export type PairingResult =
  | { ok: true; token: string; device: PairedDevice }
  | { ok: false; reason: Extract<RejectReason, "invalid_code" | "expired" | "rate_limited"> };

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function safeEqualHex(left: Buffer, rightHex: string): boolean {
  const right = Buffer.from(rightHex, "hex");
  return right.length === left.length && timingSafeEqual(left, right);
}

/**
 * 6-digit one-time codes that exist only on request, and 256-bit device tokens.
 * A code expires after 10 minutes and is invalidated after 5 wrong attempts.
 * After 20 failed attempts in an hour, all pairing is refused until the owner
 * requests a new code.
 */
export class PairingService {
  constructor(
    private readonly store: DeviceStore,
    private readonly now: Clock = Date.now,
  ) {}

  createCode(): PairingCode {
    const code = newCode();
    const salt = randomBytes(16).toString("hex");
    const createdAt = this.now();
    const expiresAt = new Date(createdAt + PAIRING_CODE_TTL_MS).toISOString();
    this.store.update((state) => {
      state.pairing = {
        codeSha256: sha256(`${salt}:${code}`).toString("hex"),
        salt,
        createdAt: new Date(createdAt).toISOString(),
        expiresAt,
        failedAttempts: 0,
      };
      // The owner actively requested a code: reset the global limit.
      state.pairingFailures = [];
    });
    return { code, expiresAt };
  }

  attempt(code: string, deviceName: string | undefined, platform: string | undefined): PairingResult {
    const now = this.now();
    return this.store.update((state): PairingResult => {
      state.pairingFailures = state.pairingFailures.filter((time) => now - time < HOUR_MS);
      if (state.pairingFailures.length >= MAX_GLOBAL_FAILURES_PER_HOUR) {
        return { ok: false, reason: "rate_limited" };
      }

      const pending = state.pairing;
      const fail = (reason: "invalid_code" | "expired"): PairingResult => {
        state.pairingFailures.push(now);
        return { ok: false, reason };
      };

      if (!pending) return fail("invalid_code");
      if (Date.parse(pending.expiresAt) <= now) {
        state.pairing = null;
        return fail("expired");
      }

      const candidate = sha256(`${pending.salt}:${String(code).trim()}`);
      if (!safeEqualHex(candidate, pending.codeSha256)) {
        pending.failedAttempts += 1;
        if (pending.failedAttempts >= MAX_ATTEMPTS_PER_CODE) state.pairing = null;
        return fail("invalid_code");
      }

      state.pairing = null;
      return { ok: true, ...issueDevice(state, deviceName, platform, now) };
    });
  }

  /**
   * Reverse pairing: an Apple TV asks to pair, the bridge issues a code that
   * the TV shows, and the owner approves the code through their assistant or the CLI.
   * The code expires after 10 minutes. Wrong approvals count towards the
   * global limit of 20 per hour.
   */
  createRequest(deviceName: string | undefined, platform: string | undefined): PairRequestResult {
    const now = this.now();
    return this.store.update((state): PairRequestResult => {
      pruneRequests(state, now);
      state.pairingFailures = state.pairingFailures.filter((time) => now - time < HOUR_MS);
      if (state.pairingFailures.length >= MAX_GLOBAL_FAILURES_PER_HOUR) return { ok: false, reason: "rate_limited" };
      while (state.pairRequests.length >= MAX_PENDING_PAIR_REQUESTS) state.pairRequests.shift();
      let code = newCode();
      while (state.pairRequests.some((request) => safeEqualHex(sha256(`${request.salt}:${code}`), request.codeSha256))) {
        code = newCode();
      }
      const salt = randomBytes(16).toString("hex");
      const request: PairRequest = {
        id: `p_${randomBytes(8).toString("hex")}`,
        codeSha256: sha256(`${salt}:${code}`).toString("hex"),
        salt,
        deviceName: sanitizeDeviceName(deviceName),
        createdAt: new Date(now).toISOString(),
        expiresAt: new Date(now + PAIRING_CODE_TTL_MS).toISOString(),
        approvedAt: null,
      };
      if (platform) request.platform = sanitizeDeviceName(platform).slice(0, 20);
      state.pairRequests.push(request);
      return { ok: true, id: request.id, code, expiresAt: request.expiresAt };
    });
  }

  /** Approves the code a waiting Apple TV shows. */
  approve(code: string): ApproveResult {
    const now = this.now();
    const candidate = String(code ?? "").replace(/[\s-]/g, "");
    return this.store.update((state): ApproveResult => {
      pruneRequests(state, now);
      state.pairingFailures = state.pairingFailures.filter((time) => now - time < HOUR_MS);
      if (state.pairingFailures.length >= MAX_GLOBAL_FAILURES_PER_HOUR) return { ok: false, reason: "rate_limited" };
      let match: PairRequest | undefined;
      for (const request of state.pairRequests) {
        // Compare against all of them without stopping early.
        if (!request.approvedAt && safeEqualHex(sha256(`${request.salt}:${candidate}`), request.codeSha256)) match = request;
      }
      if (!match || !/^\d{6}$/.test(candidate)) {
        state.pairingFailures.push(now);
        return { ok: false, reason: "invalid_code" };
      }
      match.approvedAt = new Date(now).toISOString();
      return { ok: true, deviceName: match.deviceName };
    });
  }

  /** Called by the waiting app connection: issues the device token once the code is approved. */
  completeRequest(id: string): PairRequestStatus {
    const now = this.now();
    const pending = this.store.read().pairRequests.find((request) => request.id === id);
    if (pending && !pending.approvedAt && Date.parse(pending.expiresAt) > now) return { status: "pending" };
    return this.store.update((state): PairRequestStatus => {
      const index = state.pairRequests.findIndex((request) => request.id === id);
      const request = index >= 0 ? state.pairRequests[index] : undefined;
      if (!request || Date.parse(request.expiresAt) <= now) {
        if (index >= 0) state.pairRequests.splice(index, 1);
        return { status: "gone" };
      }
      if (!request.approvedAt) return { status: "pending" };
      state.pairRequests.splice(index, 1);
      return { status: "approved", ...issueDevice(state, request.deviceName, request.platform, now) };
    });
  }

  cancelRequest(id: string): void {
    if (!this.store.read().pairRequests.some((request) => request.id === id)) return;
    this.store.update((state) => {
      state.pairRequests = state.pairRequests.filter((request) => request.id !== id);
    });
  }

  /** Apple TVs waiting for approval (without the codes). */
  pendingApprovals(): PendingApproval[] {
    const now = this.now();
    return this.store
      .read()
      .pairRequests.filter((request) => !request.approvedAt && Date.parse(request.expiresAt) > now)
      .map((request) => ({ deviceName: request.deviceName, platform: request.platform ?? null, expiresAt: request.expiresAt }));
  }

  /** Looks up a device token and updates lastSeenAt. */
  authenticate(token: string): PairedDevice | null {
    if (typeof token !== "string" || token.length < 16 || token.length > 256) return null;
    const digest = sha256(token);
    const state = this.store.read();
    let match: PairedDevice | null = null;
    for (const device of state.devices) {
      // Compare against every device without stopping early.
      if (safeEqualHex(digest, device.tokenSha256)) match = device;
    }
    if (!match) return null;
    const matchedID = match.id;
    const seenAt = new Date(this.now()).toISOString();
    this.store.update((fresh) => {
      const device = fresh.devices.find((candidate) => candidate.id === matchedID);
      if (device) device.lastSeenAt = seenAt;
    });
    return { ...match, lastSeenAt: seenAt };
  }

  /** The paired device with the token, without writing "last seen" (for frequent segment uploads). */
  findDevice(token: string): PairedDevice | null {
    if (typeof token !== "string" || token.length < 16 || token.length > 256) return null;
    const digest = sha256(token);
    let match: PairedDevice | null = null;
    for (const device of this.store.read().devices) {
      if (safeEqualHex(digest, device.tokenSha256)) match = device;
    }
    return match;
  }

  pendingCodeExpiresAt(): string | null {
    const pending = this.store.read().pairing;
    if (!pending || Date.parse(pending.expiresAt) <= this.now()) return null;
    return pending.expiresAt;
  }
}

function newCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, "0");
}

function pruneRequests(state: BridgeState, now: number): void {
  state.pairRequests = state.pairRequests.filter((request) => Date.parse(request.expiresAt) > now);
}

function issueDevice(
  state: BridgeState,
  deviceName: string | undefined,
  platform: string | undefined,
  now: number,
): { token: string; device: PairedDevice } {
  const token = randomBytes(32).toString("base64url");
  const device: PairedDevice = {
    id: `d_${randomBytes(6).toString("hex")}`,
    name: sanitizeDeviceName(deviceName),
    tokenSha256: sha256(token).toString("hex"),
    pairedAt: new Date(now).toISOString(),
    lastSeenAt: new Date(now).toISOString(),
  };
  if (platform) device.platform = sanitizeDeviceName(platform).slice(0, 20);
  state.devices.push(device);
  return { token, device };
}

export function sanitizeDeviceName(value: string | undefined): string {
  const cleaned = String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
  return cleaned || "IPPYTV";
}
