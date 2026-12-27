import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * One household = one App Store subscription: `${environment}:${originalTransactionId}`.
 * The original transaction id is stable across renewals and the same on every device
 * signed in with the Apple ID that bought it, so the iPhone and the Apple TV get the
 * same household and the same MCP address.
 */
export interface Household {
  /** Random internal id ("h_…"); the only id that may appear in logs. */
  id: string;
  key: string;
  environment: string;
  mcpToken: string;
  /** ISO time the latest known subscription period ends. */
  activeUntil: string;
  createdAt: string;
  lastSeenAt: string;
}

interface HostedState {
  version: 1;
  households: Household[];
}

/** Households are forgotten this long after their subscription ended. */
export const HOUSEHOLD_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function digestKey(value: string): string {
  return digest(value).toString("hex");
}

function newToken(): string {
  return randomBytes(32).toString("base64url");
}

/**
 * Households for hosted mode. Held in memory and written atomically (mode 0600) on
 * every change, so many households do not mean a file read per request.
 * MCP tokens are looked up through a SHA-256 index and compared in constant time.
 */
export class HostedStore {
  private readonly households = new Map<string, Household>();
  private readonly byTokenDigest = new Map<string, Household>();

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
  ) {
    if (existsSync(path)) {
      const parsed = JSON.parse(readFileSync(path, "utf8")) as Partial<HostedState>;
      for (const household of parsed.households ?? []) this.index(household);
    }
    if (this.purgeExpired() > 0) this.save();
  }

  get size(): number {
    return this.households.size;
  }

  /** Creates the household or extends it, and returns it. The period only ever moves forward. */
  upsert(environment: string, originalTransactionId: string, expiresDate: number): Household {
    const key = `${environment}:${originalTransactionId}`;
    const nowISO = new Date(this.now()).toISOString();
    const expiresISO = new Date(expiresDate).toISOString();
    let household = this.households.get(key);
    if (household) {
      if (Date.parse(household.activeUntil) < expiresDate) household.activeUntil = expiresISO;
      household.lastSeenAt = nowISO;
    } else {
      household = {
        id: `h_${randomBytes(9).toString("base64url")}`,
        key,
        environment,
        mcpToken: newToken(),
        activeUntil: expiresISO,
        createdAt: nowISO,
        lastSeenAt: nowISO,
      };
      this.index(household);
    }
    this.purgeExpired();
    this.save();
    return household;
  }

  /** A new MCP token; the old one stops working at once. */
  rotateToken(household: Household): Household {
    this.byTokenDigest.delete(digestKey(household.mcpToken));
    household.mcpToken = newToken();
    this.byTokenDigest.set(digestKey(household.mcpToken), household);
    this.save();
    return household;
  }

  findByToken(token: string): Household | null {
    if (!token) return null;
    const candidate = this.byTokenDigest.get(digestKey(token));
    if (!candidate) return null;
    return timingSafeEqual(digest(candidate.mcpToken), digest(token)) ? candidate : null;
  }

  findById(id: string): Household | null {
    for (const household of this.households.values()) if (household.id === id) return household;
    return null;
  }

  isActive(household: Household): boolean {
    return Date.parse(household.activeUntil) > this.now();
  }

  /** Removes households whose subscription ended more than 90 days ago. Returns how many. */
  purgeExpired(): number {
    const limit = this.now() - HOUSEHOLD_RETENTION_MS;
    let removed = 0;
    for (const [key, household] of this.households) {
      if (Date.parse(household.activeUntil) < limit) {
        this.households.delete(key);
        this.byTokenDigest.delete(digestKey(household.mcpToken));
        removed += 1;
      }
    }
    return removed;
  }

  private index(household: Household): void {
    this.households.set(household.key, household);
    this.byTokenDigest.set(digestKey(household.mcpToken), household);
  }

  private save(): void {
    const state: HostedState = { version: 1, households: [...this.households.values()] };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const temporary = `${this.path}.${process.pid}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temporary, 0o600);
    renameSync(temporary, this.path);
  }
}
