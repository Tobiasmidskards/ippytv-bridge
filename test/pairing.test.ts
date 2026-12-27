import { readFileSync, statSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeviceStore } from "../src/deviceStore.js";
import { PAIRING_CODE_TTL_MS, PairingService } from "../src/pairing.js";
import { tempStatePath } from "./helpers.js";

describe("PairingService", () => {
  let temp: ReturnType<typeof tempStatePath>;
  let store: DeviceStore;
  let now: number;
  let pairing: PairingService;

  beforeEach(() => {
    temp = tempStatePath();
    store = new DeviceStore(temp.path);
    now = Date.parse("2026-12-05T12:00:00Z");
    pairing = new PairingService(store, () => now);
  });
  afterEach(() => temp.cleanup());

  const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

  it("issues a token for the right code and stores only its SHA-256 in a 0600 file", () => {
    const { code } = pairing.createCode();
    expect(code).toMatch(/^\d{6}$/);
    const result = pairing.attempt(code, "Living Room", "tvOS");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(Buffer.from(result.token, "base64url")).toHaveLength(32);

    const raw = readFileSync(temp.path, "utf8");
    expect(raw).not.toContain(result.token);
    expect(raw).not.toContain(code);
    expect(raw).toContain(result.device.tokenSha256);
    expect(statSync(temp.path).mode & 0o777).toBe(0o600);
    expect(pairing.authenticate(result.token)?.id).toBe(result.device.id);
    // A code works only once.
    expect(pairing.attempt(code, "Living Room", "tvOS")).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("cannot pair before a code was ordered", () => {
    expect(pairing.attempt("123456", "x", undefined)).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("rejects a wrong code and invalidates the code after 5 failures", () => {
    const { code } = pairing.createCode();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(pairing.attempt(wrong(code), "x", undefined)).toEqual({ ok: false, reason: "invalid_code" });
    }
    expect(pairing.attempt(code, "x", undefined)).toEqual({ ok: false, reason: "invalid_code" });
    expect(store.devices()).toHaveLength(0);
  });

  it("expires a code after 10 minutes", () => {
    const { code } = pairing.createCode();
    now += PAIRING_CODE_TTL_MS + 1;
    expect(pairing.attempt(code, "x", undefined)).toEqual({ ok: false, reason: "expired" });
  });

  it("refuses all pairing after 20 failures in an hour until a new code is ordered", () => {
    const first = pairing.createCode();
    for (let attempt = 0; attempt < 20; attempt += 1) pairing.attempt(wrong(first.code), "x", undefined);
    const { code } = (() => {
      // Ordering a code resets the limit, so check the limit before that.
      expect(pairing.attempt("123456", "x", undefined)).toEqual({ ok: false, reason: "rate_limited" });
      return pairing.createCode();
    })();
    expect(pairing.attempt(code, "x", undefined).ok).toBe(true);
  });

  it("rejects unknown and revoked tokens", () => {
    const { code } = pairing.createCode();
    const result = pairing.attempt(code, "Living Room", "tvOS");
    if (!result.ok) throw new Error("expected pairing");
    expect(pairing.authenticate("not-a-real-token-at-all")).toBeNull();
    expect(store.revoke(result.device.id)).toBe(true);
    expect(pairing.authenticate(result.token)).toBeNull();
  });

  it("shares state between instances through the file (CLI pair + running service)", () => {
    const cli = new PairingService(new DeviceStore(temp.path), () => now);
    const { code } = cli.createCode();
    expect(pairing.attempt(code, "Living Room", "tvOS").ok).toBe(true);
  });
});

describe("PairingService: the TV shows a code, the owner approves it", () => {
  let temp: ReturnType<typeof tempStatePath>;
  let store: DeviceStore;
  let now: number;
  let pairing: PairingService;

  beforeEach(() => {
    temp = tempStatePath();
    store = new DeviceStore(temp.path);
    now = Date.parse("2026-12-05T12:00:00Z");
    pairing = new PairingService(store, () => now);
  });
  afterEach(() => temp.cleanup());

  function request(name = "Living Room") {
    const result = pairing.createRequest(name, "tvOS");
    if (!result.ok) throw new Error("expected a request");
    return result;
  }

  it("issues a token only after the shown code is approved, and stores neither code nor token", () => {
    const pending = request();
    expect(pending.code).toMatch(/^\d{6}$/);
    expect(pairing.completeRequest(pending.id)).toEqual({ status: "pending" });
    expect(pairing.pendingApprovals()).toEqual([{ deviceName: "Living Room", platform: "tvOS", expiresAt: pending.expiresAt }]);

    expect(pairing.approve(`${pending.code.slice(0, 3)} ${pending.code.slice(3)}`)).toEqual({ ok: true, deviceName: "Living Room" });
    const done = pairing.completeRequest(pending.id);
    expect(done.status).toBe("approved");
    if (done.status !== "approved") return;
    const raw = readFileSync(temp.path, "utf8");
    expect(raw).not.toContain(done.token);
    expect(raw).not.toContain(pending.code);
    expect(pairing.authenticate(done.token)?.name).toBe("Living Room");
    expect(pairing.pendingApprovals()).toEqual([]);
    // The code is used up.
    expect(pairing.approve(pending.code)).toEqual({ ok: false, reason: "invalid_code" });
  });

  it("expires a request after 10 minutes", () => {
    const pending = request();
    now += PAIRING_CODE_TTL_MS + 1;
    expect(pairing.approve(pending.code)).toEqual({ ok: false, reason: "invalid_code" });
    expect(pairing.completeRequest(pending.id)).toEqual({ status: "gone" });
  });

  it("keeps at most three waiting TVs and forgets a cancelled one", () => {
    const first = request("One");
    request("Two");
    request("Three");
    request("Four");
    expect(pairing.pendingApprovals().map((entry) => entry.deviceName)).toEqual(["Two", "Three", "Four"]);
    expect(pairing.completeRequest(first.id)).toEqual({ status: "gone" });
    const last = request("Five");
    pairing.cancelRequest(last.id);
    expect(pairing.pendingApprovals().map((entry) => entry.deviceName)).toEqual(["Three", "Four"]);
  });

  it("counts wrong approvals towards the hourly limit", () => {
    const pending = request();
    const wrongCode = pending.code === "000000" ? "111111" : "000000";
    for (let attempt = 0; attempt < 20; attempt += 1) expect(pairing.approve(wrongCode).ok).toBe(false);
    expect(pairing.approve(pending.code)).toEqual({ ok: false, reason: "rate_limited" });
    expect(pairing.createRequest("New", "tvOS")).toEqual({ ok: false, reason: "rate_limited" });
  });

  it("creates and keeps one MCP token in the 0600 state file", () => {
    const token = store.ensureMcpToken();
    expect(token.length).toBeGreaterThanOrEqual(43);
    expect(new DeviceStore(temp.path).ensureMcpToken()).toBe(token);
    expect(statSync(temp.path).mode & 0o777).toBe(0o600);
    // Other state survives alongside the token.
    request();
    expect(store.ensureMcpToken()).toBe(token);
  });
});
