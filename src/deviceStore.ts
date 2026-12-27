import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { randomBytes } from "node:crypto";

export interface PairedDevice {
  id: string;
  name: string;
  platform?: string;
  tokenSha256: string;
  pairedAt: string;
  lastSeenAt: string | null;
}

export interface PendingPairing {
  codeSha256: string;
  salt: string;
  createdAt: string;
  expiresAt: string;
  failedAttempts: number;
}

/** An Apple TV that has asked to pair and shows a code for the owner to approve. */
export interface PairRequest {
  id: string;
  codeSha256: string;
  salt: string;
  deviceName: string;
  platform?: string;
  createdAt: string;
  expiresAt: string;
  approvedAt: string | null;
}

export interface BridgeState {
  version: 1;
  devices: PairedDevice[];
  pairing: PendingPairing | null;
  /** Pending reverse pairings (the code is shown on the TV). */
  pairRequests: PairRequest[];
  /** Times (ms) of failed pairing attempts, for the global limit. */
  pairingFailures: number[];
  /** The MCP token `serve` creates itself when IPPYTV_BRIDGE_MCP_TOKEN is not set. */
  mcpToken?: string;
  /** Token in the path of the `/live/` endpoints (256 bits). `ippytv-bridge live-url --rotate` replaces it. */
  liveToken?: string;
}

function emptyState(): BridgeState {
  return { version: 1, devices: [], pairing: null, pairRequests: [], pairingFailures: [] };
}

/**
 * Paired devices and any pending pairing code in one small JSON file.
 * The file is read on every operation, so the CLI (`pair`, `revoke`) and a running
 * service share state. It is written atomically with mode 0600, and device tokens
 * are stored only as SHA-256.
 */
export class DeviceStore {
  constructor(readonly path: string) {}

  read(): BridgeState {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
      throw error;
    }
    try {
      const parsed = JSON.parse(raw) as Partial<BridgeState>;
      const state: BridgeState = {
        version: 1,
        devices: Array.isArray(parsed.devices) ? parsed.devices : [],
        pairing: parsed.pairing ?? null,
        pairRequests: Array.isArray(parsed.pairRequests) ? parsed.pairRequests : [],
        pairingFailures: Array.isArray(parsed.pairingFailures) ? parsed.pairingFailures : [],
      };
      if (typeof parsed.mcpToken === "string" && parsed.mcpToken) state.mcpToken = parsed.mcpToken;
      if (typeof parsed.liveToken === "string" && parsed.liveToken) state.liveToken = parsed.liveToken;
      return state;
    } catch {
      throw new Error(`The state file ${this.path} could not be read as JSON.`);
    }
  }

  write(state: BridgeState): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.path);
  }

  update<T>(mutate: (state: BridgeState) => T): T {
    const state = this.read();
    const result = mutate(state);
    this.write(state);
    return result;
  }

  /** The stored MCP token, or a new 256-bit one that is stored the first time. */
  ensureMcpToken(): string {
    const existing = this.read().mcpToken;
    if (existing) return existing;
    return this.update((state) => {
      state.mcpToken ??= randomBytes(32).toString("base64url");
      return state.mcpToken;
    });
  }

  /** The stored live token, or a new 256-bit one that is stored the first time. */
  ensureLiveToken(): string {
    const existing = this.read().liveToken;
    if (existing) return existing;
    return this.update((state) => {
      state.liveToken ??= randomBytes(32).toString("base64url");
      return state.liveToken;
    });
  }

  /** A new live token. The old one stops working, also in a running bridge. */
  rotateLiveToken(): string {
    return this.update((state) => {
      state.liveToken = randomBytes(32).toString("base64url");
      return state.liveToken;
    });
  }

  /** The current live token without creating one; read from the file every time. */
  liveToken(): string | undefined {
    return this.read().liveToken;
  }

  devices(): PairedDevice[] {
    return this.read().devices;
  }

  /** Removes a device. Returns false if the id does not exist. */
  revoke(id: string): boolean {
    return this.update((state) => {
      const before = state.devices.length;
      state.devices = state.devices.filter((device) => device.id !== id);
      return state.devices.length !== before;
    });
  }
}
