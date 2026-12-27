import { createHash, sign, X509Certificate } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, describe, expect, it } from "vitest";
import { loadHostedConfig } from "../src/config.js";
import { APPLE_ROOT_CA_G3_DER_BASE64, APPLE_ROOT_CA_G3_SHA256 } from "../src/hosted/appleRootCA.js";
import { startHostedServer, type HostedServer } from "../src/hosted/hostedServer.js";
import { HOUSEHOLD_RETENTION_MS, HostedStore } from "../src/hosted/hostedStore.js";
import { SubscriptionVerifier, type SubscriptionVerifierOptions } from "../src/hosted/subscriptionVerifier.js";
import { HOSTED_NOT_CONNECTED_HINT, HOSTED_SUBSCRIPTION_ENDED } from "../src/mcpServer.js";
import { CHANNELS, FakeApp, delay, stateFor, tempStatePath, type Message } from "./helpers.js";

// Synthetic test PKI (test/fixtures/hosted, made with openssl and ext.cnf there):
// root → intermediate (Apple's WWDR OID) → leaf (Apple's receipt-signing OID), all EC P-256.
// leaf-no-oid.pem and selfsigned.pem share the leaf's key. Nothing here is Apple's or real.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/hosted/${name}`, import.meta.url), "utf8");
const der = (pem: string) => new X509Certificate(pem).raw;
const ROOT = fixture("root.pem");
const INTERMEDIATE = fixture("intermediate.pem");
const LEAF = fixture("leaf.pem");
const LEAF_KEY = fixture("leaf.key");
const CHAIN = [LEAF, INTERMEDIATE, ROOT].map((pem) => der(pem).toString("base64"));

const BUNDLE = "dk.ippytv";
const PRODUCT = "dk.ippytv.connect.monthly";
const PUBLIC_URL = "https://connect.example.test";

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Date.now();
  return {
    transactionId: "2000000000000101",
    originalTransactionId: "2000000000000001",
    bundleId: BUNDLE,
    productId: PRODUCT,
    type: "Auto-Renewable Subscription",
    environment: "Sandbox",
    purchaseDate: now - 60_000,
    signedDate: now,
    expiresDate: now + 60 * 60_000,
    ...overrides,
  };
}

function signed(body: Record<string, unknown>, chain: string[] = CHAIN, key = LEAF_KEY): string {
  const header = Buffer.from(JSON.stringify({ alg: "ES256", x5c: chain })).toString("base64url");
  const claims = Buffer.from(JSON.stringify(body)).toString("base64url");
  const signature = sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `${header}.${claims}.${signature.toString("base64url")}`;
}

function verifier(options: Partial<SubscriptionVerifierOptions> = {}): SubscriptionVerifier {
  return new SubscriptionVerifier({
    bundleId: BUNDLE,
    appAppleId: 6807158447,
    environments: ["Production", "Sandbox"],
    productIds: [PRODUCT],
    trustedRootsDer: [der(ROOT)],
    ...options,
  });
}

describe("SubscriptionVerifier", () => {
  it("accepts a valid Apple-signed subscription transaction", () => {
    const result = verifier().verify(signed(payload()));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.subscription.environment).toBe("Sandbox");
      expect(result.subscription.originalTransactionId).toBe("2000000000000001");
    }
  });

  it.each([
    ["expired", payload({ expiresDate: Date.now() - 1_000 }), "expired"],
    ["revoked", payload({ revocationDate: Date.now() - 1_000, revocationReason: 0 }), "revoked"],
    ["another app", payload({ bundleId: "com.example.other" }), "wrong_app"],
    ["another product", payload({ productId: "dk.ippytv.other" }), "wrong_product"],
    ["the Xcode test environment", payload({ environment: "Xcode" }), "wrong_environment"],
    ["the LocalTesting environment", payload({ environment: "LocalTesting" }), "wrong_environment"],
    ["a one-time purchase", payload({ type: "Non-Consumable" }), "not_subscription"],
    ["Production for another App Apple ID", payload({ environment: "Production", appAppleId: 1 }), "wrong_app"],
  ])("rejects %s", (_name, body, reason) => {
    expect(verifier().verify(signed(body))).toEqual({ ok: false, reason });
  });

  it("rejects an environment that is not turned on", () => {
    expect(verifier({ environments: ["Production"] }).verify(signed(payload()))).toEqual({
      ok: false,
      reason: "wrong_environment",
    });
  });

  it("rejects a self-signed chain and a chain to another root", () => {
    const self = der(fixture("selfsigned.pem")).toString("base64");
    expect(verifier().verify(signed(payload(), [self, self, self]))).toEqual({ ok: false, reason: "invalid_chain" });
    // The real Apple root does not trust the synthetic chain.
    expect(verifier({ trustedRootsDer: undefined }).verify(signed(payload()))).toEqual({ ok: false, reason: "invalid_chain" });
    // The root inside x5c is never trusted on its own.
    expect(verifier({ trustedRootsDer: [Buffer.from(APPLE_ROOT_CA_G3_DER_BASE64, "base64")] }).verify(signed(payload()))).toEqual({
      ok: false,
      reason: "invalid_chain",
    });
  });

  it("rejects a leaf without Apple's receipt-signing OID", () => {
    const chain = [der(fixture("leaf-no-oid.pem")).toString("base64"), CHAIN[1]!, CHAIN[2]!];
    expect(verifier().verify(signed(payload(), chain))).toEqual({ ok: false, reason: "invalid_chain" });
  });

  it("rejects a tampered payload and malformed input", () => {
    const [header, , signature] = signed(payload()).split(".");
    const forged = Buffer.from(JSON.stringify(payload({ expiresDate: Date.now() + 10 * 365 * 86_400_000 }))).toString("base64url");
    expect(verifier().verify(`${header}.${forged}.${signature}`)).toEqual({ ok: false, reason: "invalid_signature" });
    expect(verifier().verify("not-a-jws")).toEqual({ ok: false, reason: "malformed" });
    expect(verifier().verify(42)).toEqual({ ok: false, reason: "malformed" });
    expect(verifier().verify("a".repeat(40_000))).toEqual({ ok: false, reason: "malformed" });
  });

  it("pins the real Apple Root CA G3", () => {
    const root = Buffer.from(APPLE_ROOT_CA_G3_DER_BASE64, "base64");
    const fingerprint = createHash("sha256").update(root).digest("hex");
    expect(fingerprint).toBe("63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179");
    expect(APPLE_ROOT_CA_G3_SHA256).toBe(fingerprint);
    expect(new X509Certificate(root).subject).toContain("CN=Apple Root CA - G3");
  });
});

describe("HostedStore", () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

  it("keeps one household and token per subscription, rotates, persists with mode 0600 and purges", () => {
    const temp = tempStatePath();
    cleanups.push(temp.cleanup);
    let now = Date.parse("2027-01-01T00:00:00Z");
    const store = new HostedStore(temp.path, () => now);
    const first = store.upsert("Sandbox", "1", now + 1_000);
    const again = store.upsert("Sandbox", "1", now + 500);
    expect(again.id).toBe(first.id);
    expect(again.mcpToken).toBe(first.mcpToken);
    expect(Date.parse(again.activeUntil)).toBe(now + 1_000);
    expect(store.upsert("Production", "1", now + 1_000).id).not.toBe(first.id);
    expect(statSync(temp.path).mode & 0o777).toBe(0o600);

    const oldToken = first.mcpToken;
    store.rotateToken(first);
    expect(store.findByToken(oldToken)).toBeNull();
    expect(store.findByToken(first.mcpToken)?.id).toBe(first.id);

    const reloaded = new HostedStore(temp.path, () => now);
    expect(reloaded.findByToken(first.mcpToken)?.id).toBe(first.id);
    expect(readFileSync(temp.path, "utf8")).not.toContain(oldToken);

    now += 1_000 + HOUSEHOLD_RETENTION_MS + 1;
    expect(new HostedStore(temp.path, () => now).size).toBe(0);
  });
});

describe("loadHostedConfig", () => {
  it("requires an https public URL on the default port", () => {
    expect(() => loadHostedConfig({})).toThrow(/IPPYTV_HOSTED_PUBLIC_URL/);
    expect(() => loadHostedConfig({ IPPYTV_HOSTED_PUBLIC_URL: "http://connect.example.test" })).toThrow(/https/);
    expect(() => loadHostedConfig({ IPPYTV_HOSTED_PUBLIC_URL: "https://connect.example.test:8443" })).toThrow(/443/);
    expect(() =>
      loadHostedConfig({ IPPYTV_HOSTED_PUBLIC_URL: PUBLIC_URL, IPPYTV_HOSTED_ENVIRONMENTS: "Production,Xcode" }),
    ).toThrow(/Production and Sandbox/);
    const config = loadHostedConfig({ IPPYTV_HOSTED_PUBLIC_URL: `${PUBLIC_URL}/`, HOME: "/tmp/home" });
    expect(config).toMatchObject({
      publicUrl: PUBLIC_URL,
      host: "127.0.0.1",
      port: 8790,
      environments: ["Production", "Sandbox"],
      productIds: [PRODUCT],
      trustProxy: false,
    });
  });
});

describe("hosted bridge", () => {
  let hosted: HostedServer | undefined;
  let temp: ReturnType<typeof tempStatePath> | undefined;
  const apps: FakeApp[] = [];
  const clients: Client[] = [];
  const logs: string[] = [];
  afterEach(async () => {
    for (const client of clients.splice(0)) await client.close().catch(() => {});
    for (const app of apps.splice(0)) app.close();
    await hosted?.stop();
    hosted = undefined;
    temp?.cleanup();
    logs.length = 0;
  });

  async function start(options: { connectionRateLimit?: { windowMs: number; max: number } } = {}) {
    temp = tempStatePath();
    const store = new HostedStore(temp.path);
    hosted = await startHostedServer({
      host: "127.0.0.1",
      port: 0,
      publicUrl: PUBLIC_URL,
      store,
      verifier: verifier(),
      log: (message) => logs.push(message),
      toolTimeouts: { playConfirmMs: 1_500, aliveMs: 1_000 },
      ...options,
    });
    return { base: `http://127.0.0.1:${hosted.port}`, store };
  }

  /** The public URLs point at the TLS proxy; tests talk to the local port. */
  function local(base: string, publicUrl: string): string {
    return `${base}${new URL(publicUrl).pathname}`;
  }

  async function connection(base: string, jws: string, rotate = false) {
    const response = await fetch(`${base}/v1/connection${rotate ? "/rotate" : ""}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ signedTransaction: jws }),
    });
    return { status: response.status, body: (await response.json()) as { mcpUrl: string; appUrl: string; activeUntil: string; error?: string } };
  }

  async function hostedApp(base: string, jws: string, name: string): Promise<{ app: FakeApp; reply: Message }> {
    const app = await FakeApp.connect(`${base.replace("http", "ws")}/app`);
    apps.push(app);
    app.send({ type: "hosted_hello", protocol: 1, signedTransaction: jws, deviceName: name, platform: "tvOS", appVersion: "1.1.0" });
    const reply = await app.next((message) => message.type === "welcome" || message.type === "rejected");
    return { app, reply };
  }

  /** A fake app that answers like IPPYTV with its own channel. */
  function serve(app: FakeApp, channelIndex: number, label: string) {
    const channel = CHANNELS[channelIndex]!;
    const calls: string[] = [];
    app.handler = (method) => {
      calls.push(method);
      switch (method) {
        case "status":
          return { ok: true, result: stateFor(null, "idle") };
        case "set_activity":
          return { ok: true, result: { active: true } };
        case "play_channel":
          setTimeout(() => app.send({ type: "event", event: "state", data: stateFor(channel, "playing") }), 20);
          return { ok: true, result: { channel, state: stateFor(channel, "connecting") } };
        case "get_guide":
          return { ok: true, result: { channel, now: { title: `${label} news`, start: "2026-12-05T18:30:00Z", end: "2026-12-05T19:00:00Z" }, next: null } };
        case "screenshot":
          return { ok: true, result: { mimeType: "image/jpeg", data: Buffer.from(label).toString("base64"), width: 1, height: 1, screen: "player", videoIncluded: true, videoReason: null, foreground: "active" } };
        default:
          return { ok: false, error: { code: "unsupported", message: "no" } };
      }
    };
    return calls;
  }

  async function mcp(url: string): Promise<Client> {
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    clients.push(client);
    return client;
  }

  const text = (result: unknown) =>
    ((result as { content: Array<{ type: string; text?: string; data?: string }> }).content ?? [])
      .map((item) => item.text ?? item.data ?? "")
      .join("\n");

  it("gives the same address to every device of a household and keeps households apart", async () => {
    const { base } = await start();
    const jwsA = signed(payload({ originalTransactionId: "1000000000000001" }));
    const jwsA2 = signed(payload({ originalTransactionId: "1000000000000001", transactionId: "1000000000000099" }));
    const jwsB = signed(payload({ originalTransactionId: "1000000000000002" }));

    const a = await connection(base, jwsA);
    expect(a.status).toBe(200);
    expect(a.body.mcpUrl).toMatch(/^https:\/\/connect\.example\.test\/mcp\/[A-Za-z0-9_-]{43}$/);
    expect(a.body.appUrl).toBe("wss://connect.example.test/app");
    expect((await connection(base, jwsA2)).body.mcpUrl).toBe(a.body.mcpUrl);
    const b = await connection(base, jwsB);
    expect(b.body.mcpUrl).not.toBe(a.body.mcpUrl);

    const appA = await hostedApp(base, jwsA, "Living Room");
    const appB = await hostedApp(base, jwsB, "Kitchen");
    expect(appA.reply).toMatchObject({ type: "welcome", activeUntil: expect.any(String) });
    expect(appB.reply.deviceId).not.toBe(appA.reply.deviceId);
    const callsA = serve(appA.app, 0, "household-a");
    const callsB = serve(appB.app, 1, "household-b");

    const clientA = await mcp(local(base, a.body.mcpUrl));
    const played = await clientA.callTool({ name: "ippytv_play_channel", arguments: { channel: "DR1" } });
    expect(text(played)).toContain("Now playing DR1");
    expect(text(await clientA.callTool({ name: "ippytv_get_guide", arguments: { channel: "DR1" } }))).toContain("household-a news");
    const shot = await clientA.callTool({ name: "ippytv_screenshot", arguments: {} });
    expect(text(shot)).toContain(Buffer.from("household-a").toString("base64"));
    const status = text(await clientA.callTool({ name: "ippytv_status", arguments: {} }));
    expect(status).toContain('"mode": "hosted"');
    expect(status).toContain('"activeUntil"');
    expect(status).toContain("Living Room");
    expect(status).not.toContain("Kitchen");

    expect(callsA).toEqual(expect.arrayContaining(["play_channel", "get_guide", "screenshot"]));
    expect(callsB).not.toContain("play_channel");
    expect(callsB).not.toContain("get_guide");
    expect(callsB).not.toContain("screenshot");
    // Nothing for live in browser in hosted mode.
    expect([...callsA, ...callsB]).not.toContain("set_live_viewers");

    const clientB = await mcp(local(base, b.body.mcpUrl));
    expect(text(await clientB.callTool({ name: "ippytv_get_guide", arguments: { channel: "NRK1" } }))).toContain("household-b news");
    expect(callsA.filter((call) => call === "get_guide")).toHaveLength(1);
  });

  it("rejects unknown and rotated addresses, and transactions that are not valid", async () => {
    const { base } = await start();
    const jws = signed(payload());
    const first = await connection(base, jws);
    const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } };
    const post = (url: string) =>
      fetch(url, { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify(init) });
    expect((await post(local(base, first.body.mcpUrl))).status).toBe(200);
    expect((await post(`${base}/mcp/${"x".repeat(43)}`)).status).toBe(401);
    expect((await post(`${base}/mcp`)).status).toBe(401);

    const rotated = await connection(base, jws, true);
    expect(rotated.status).toBe(200);
    expect(rotated.body.mcpUrl).not.toBe(first.body.mcpUrl);
    expect((await post(local(base, first.body.mcpUrl))).status).toBe(401);
    expect((await post(local(base, rotated.body.mcpUrl))).status).toBe(200);
    expect((await connection(base, jws)).body.mcpUrl).toBe(rotated.body.mcpUrl);

    expect(await connection(base, signed(payload({ bundleId: "com.example.other" })))).toEqual({
      status: 403,
      body: { error: "subscription_inactive" },
    });
    expect((await connection(base, signed(payload({ expiresDate: Date.now() - 1 })))).status).toBe(403);
    const bad = await fetch(`${base}/v1/connection`, { method: "POST", body: "{" });
    expect(bad.status).toBe(400);
    const huge = await fetch(`${base}/v1/connection`, { method: "POST", body: JSON.stringify({ signedTransaction: "a".repeat(70_000) }) });
    expect(huge.status).toBe(413);

    const { reply, app } = await hostedApp(base, signed(payload({ productId: "dk.ippytv.other" })), "TV");
    expect(reply).toEqual({ type: "rejected", reason: "subscription_inactive" });
    expect(await app.closed()).toBe(4003);
  });

  it("rate limits connection requests per address", async () => {
    const { base } = await start({ connectionRateLimit: { windowMs: 60_000, max: 2 } });
    const jws = signed(payload());
    expect((await connection(base, jws)).status).toBe(200);
    expect((await connection(base, jws)).status).toBe(200);
    expect(await connection(base, jws)).toEqual({ status: 429, body: { error: "rate_limited" } });
  });

  it("closes the app connection when the period ends, tells the assistant, and recovers on renewal", async () => {
    const { base } = await start();
    const shortJws = signed(payload({ expiresDate: Date.now() + 700 }));
    const { body } = await connection(base, shortJws);
    const { app, reply } = await hostedApp(base, shortJws, "Living Room");
    expect(reply.type).toBe("welcome");
    serve(app, 0, "household-a");

    const rejected = await app.next((message) => message.type === "rejected", 3_000);
    expect(rejected).toEqual({ type: "rejected", reason: "subscription_inactive" });
    expect(await app.closed()).toBe(4003);

    const client = await mcp(local(base, body.mcpUrl));
    const ended = await client.callTool({ name: "ippytv_play_channel", arguments: { channel: "DR1" } });
    expect(ended.isError).toBe(true);
    expect(text(ended)).toBe(HOSTED_SUBSCRIPTION_ENDED);
    expect(text(await client.callTool({ name: "ippytv_working_start", arguments: {} }))).toBe(HOSTED_SUBSCRIPTION_ENDED);

    // An expired transaction cannot reconnect …
    const again = await hostedApp(base, shortJws, "Living Room");
    expect(again.reply).toEqual({ type: "rejected", reason: "subscription_inactive" });

    // … and the renewed one restores the same address without new setup.
    const renewed = signed(payload({ transactionId: "2000000000000102", expiresDate: Date.now() + 60 * 60_000 }));
    const back = await hostedApp(base, renewed, "Living Room");
    expect(back.reply.type).toBe("welcome");
    serve(back.app, 0, "household-a");
    expect(text(await client.callTool({ name: "ippytv_get_guide", arguments: { channel: "DR1" } }))).toContain("household-a news");
    expect((await connection(base, renewed)).body.mcpUrl).toBe(body.mcpUrl);
  });

  it("replaces an older connection of the same household", async () => {
    const { base } = await start();
    const jws = signed(payload());
    const first = await hostedApp(base, jws, "Living Room");
    const second = await hostedApp(base, jws, "Living Room");
    expect(second.reply.type).toBe("welcome");
    expect(await first.app.next((message) => message.type === "rejected")).toEqual({ type: "rejected", reason: "replaced" });
    expect(await first.app.closed()).toBe(4000);
  });

  it("offers no pairing or Apple TV tools and never mentions pyatv setup", async () => {
    const { base } = await start();
    const { body } = await connection(base, signed(payload()));
    const client = await mcp(local(base, body.mcpUrl));
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["ippytv_status", "ippytv_play_channel", "ippytv_get_guide", "ippytv_screenshot"]));
    expect(names.filter((name) => name.startsWith("appletv_") || name.includes("pairing") || name.includes("approve"))).toEqual([]);
    const notConnected = [
      await client.callTool({ name: "ippytv_play_channel", arguments: { channel: "DR1" } }),
      await client.callTool({ name: "ippytv_status", arguments: {} }),
      await client.callTool({ name: "ippytv_playback", arguments: { action: "pause" } }),
      await client.callTool({ name: "ippytv_list_groups", arguments: {} }),
    ].map(text);
    const everything = [JSON.stringify(tools), client.getInstructions() ?? "", ...notConnected].join("\n");
    for (const forbidden of ["IPPYTV_APPLETV", "appletv_", "pyatv", "pairing", "approve", "6-digit"]) {
      expect(everything).not.toContain(forbidden);
    }
    expect(notConnected[0]).toContain("cannot turn on the Apple TV or open IPPYTV");
    expect(notConnected[3]).toContain(HOSTED_NOT_CONNECTED_HINT);
    expect(client.getInstructions()).toContain("cannot turn on the Apple TV");
  });

  it("never logs tokens, signed transactions or transaction ids", async () => {
    const { base } = await start();
    const jws = signed(payload({ originalTransactionId: "7777777777777777" }));
    const { body } = await connection(base, jws);
    await connection(base, jws, true);
    await connection(base, signed(payload({ bundleId: "x" })));
    const { app } = await hostedApp(base, jws, "Living Room");
    app.close();
    await delay(50);
    const token = body.mcpUrl.split("/").pop()!;
    const log = logs.join("\n");
    expect(log.length).toBeGreaterThan(0);
    for (const secret of [token, jws.slice(0, 40), "7777777777777777", PUBLIC_URL]) expect(log).not.toContain(secret);
  });
});
