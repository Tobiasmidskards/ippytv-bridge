import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import { AppNotConnectedError, AppRequestError } from "../src/appLink.js";
import type { AppState } from "../src/protocol.js";
import { CHANNELS, FakeApp, pairedApp, startLink, stateFor } from "./helpers.js";

describe("AppLink", () => {
  let env: Awaited<ReturnType<typeof startLink>>;
  afterEach(async () => env?.close());

  it("closes a connection that does not authenticate in time", async () => {
    env = await startLink({ authTimeoutMs: 150 });
    const app = await FakeApp.connect(env.url);
    expect(await app.closed()).toBe(4001);
    expect(env.link.isConnected).toBe(false);
  });

  it("rejects an unknown token and a wrong protocol version", async () => {
    env = await startLink();
    const stranger = await FakeApp.connect(env.url);
    expect(await stranger.hello("x".repeat(43))).toMatchObject({ type: "rejected", reason: "unknown_token" });
    expect(await stranger.closed()).toBe(4003);

    const old = await FakeApp.connect(env.url);
    old.send({ type: "hello", protocol: 99, token: "x".repeat(43) });
    expect(await old.next()).toMatchObject({ type: "rejected", reason: "protocol" });
    expect(env.link.isConnected).toBe(false);
  });

  it("rejects pairing without an ordered code", async () => {
    env = await startLink();
    const app = await FakeApp.connect(env.url);
    expect(await app.pair("123456")).toMatchObject({ type: "rejected", reason: "invalid_code" });
  });

  it("pairs with a code and reconnects with the issued token", async () => {
    env = await startLink();
    const { app, token } = await pairedApp(env.url, env.pairing);
    expect(env.link.isConnected).toBe(true);
    expect(env.link.connection?.deviceName).toBe("Living Room");
    app.close();
    await app.closed();

    const again = await FakeApp.connect(env.url);
    expect(await again.hello(token)).toMatchObject({ type: "welcome", bridgeVersion: "0.1.0" });
    expect(env.link.isConnected).toBe(true);
  });

  it("rejects a revoked device", async () => {
    env = await startLink();
    const { app, token } = await pairedApp(env.url, env.pairing);
    app.close();
    const [device] = env.store.devices();
    env.store.revoke(device!.id);
    const again = await FakeApp.connect(env.url);
    expect(await again.hello(token)).toMatchObject({ type: "rejected", reason: "unknown_token" });
  });

  it("lets a new connection replace the old one", async () => {
    env = await startLink();
    const { app: first, token } = await pairedApp(env.url, env.pairing);
    const second = await FakeApp.connect(env.url);
    expect(await second.hello(token)).toMatchObject({ type: "welcome" });
    expect(await first.next((message) => message.type === "rejected")).toMatchObject({ reason: "replaced" });
    expect(await first.closed()).toBe(4000);
    expect(env.link.isConnected).toBe(true);

    second.handler = () => ({ ok: true, result: { from: "second" } });
    expect(await env.link.request("status")).toEqual({ from: "second" });
  });

  it("correlates responses, surfaces app errors and times out", async () => {
    env = await startLink({ requestTimeoutMs: 200, libraryRequestTimeoutMs: 200 });
    const { app } = await pairedApp(env.url, env.pairing);
    app.handler = (method, params) => {
      if (method === "get_guide") return { ok: false, error: { code: "not_found", message: "The channel was not found." } };
      if (method === "list_groups") return null; // never answers
      return { ok: true, result: { method, params } };
    };
    await expect(env.link.request("search_channels", { query: "dr" })).resolves.toEqual({
      method: "search_channels",
      params: { query: "dr" },
    });
    await expect(env.link.request("get_guide", { channel: "x" })).rejects.toMatchObject({ code: "not_found" });
    await expect(env.link.request("list_groups")).rejects.toBeInstanceOf(AppRequestError);
  });

  it("gives diagnose_channel its own timeout for the account check and the bounded stream analysis", async () => {
    env = await startLink({ libraryRequestTimeoutMs: 100, diagnoseTimeoutMs: 2_000 });
    const { app } = await pairedApp(env.url, env.pairing);
    // Answers after 250 ms: later than the library timeout, well within the diagnosis one.
    app.handler = (method, params) => {
      const id = app.messages.at(-1)?.id;
      setTimeout(() => app.send({ type: "response", id, ok: true, result: { method, params } }), 250);
      return null;
    };
    await expect(env.link.request("diagnose_channel", {})).resolves.toMatchObject({ method: "diagnose_channel" });
    await expect(env.link.request("channel_variants", { channel: "DR1" })).rejects.toMatchObject({ code: "timeout" });
  });

  it("gives play_channel the long timeout while the app may open a profile itself", async () => {
    env = await startLink({ libraryRequestTimeoutMs: 100, refreshTimeoutMs: 2_000 });
    const { app } = await pairedApp(env.url, env.pairing);
    // Answers after 250 ms: later than the library timeout, well within the long one.
    app.handler = (method, params) => {
      const id = app.messages.at(-1)?.id;
      setTimeout(() => app.send({ type: "response", id, ok: true, result: { method, params } }), 250);
      return null;
    };
    const showScreen = async (screen: AppState["screen"]) => {
      app.send({ type: "event", event: "state", data: { ...stateFor(null, "idle"), screen } });
      expect((await env.link.waitForState((state) => state.screen === screen, 2_000)).matched).toBe(true);
    };

    // Right after connecting the app's state has not arrived yet.
    await expect(env.link.request("play_channel", { channel: "DR1" })).resolves.toMatchObject({ method: "play_channel" });

    await showScreen("profiles");
    await expect(env.link.request("play_channel", { channel: "DR1" })).resolves.toMatchObject({ method: "play_channel" });

    await showScreen("launching");
    await expect(env.link.request("play_channel", { channel: "DR1" })).resolves.toMatchObject({ method: "play_channel" });

    await showScreen("library");
    await expect(env.link.request("play_channel", { channel: "DR1" })).rejects.toMatchObject({ code: "timeout" });
    await expect(env.link.request("search_channels", { query: "DR1" })).rejects.toMatchObject({ code: "timeout" });
  });

  it("caches the latest state and waits for a matching one", async () => {
    env = await startLink();
    const { app } = await pairedApp(env.url, env.pairing);
    app.send({ type: "event", event: "state", data: stateFor(null, "idle") });
    const waiting = env.link.waitForState((state) => state.playback.state === "playing", 2_000);
    app.send({ type: "event", event: "state", data: stateFor(CHANNELS[0]!, "connecting") });
    app.send({ type: "event", event: "state", data: stateFor(CHANNELS[0]!, "playing") });
    const outcome = await waiting;
    expect(outcome.matched).toBe(true);
    expect(env.link.state?.playback.channel?.name).toBe("DR1");
  });

  it("fails pending requests and clears state when the app disconnects", async () => {
    env = await startLink();
    const { app } = await pairedApp(env.url, env.pairing);
    app.send({ type: "event", event: "state", data: stateFor(null, "idle") });
    const pending = env.link.request("status");
    app.close();
    await expect(pending).rejects.toBeInstanceOf(AppNotConnectedError);
    expect(env.link.state).toBeNull();
    await expect(env.link.request("status")).rejects.toBeInstanceOf(AppNotConnectedError);
  });

  it("terminates a connection that stops answering pings", async () => {
    env = await startLink({ pingIntervalMs: 50, deadAfterMs: 120 });
    const { app } = await pairedApp(env.url, env.pairing);
    // Stop automatic pong replies by pausing the underlying socket.
    (app.socket as unknown as { _socket: { pause(): void } })._socket.pause();
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(env.link.isConnected).toBe(false);
  });

  it("checks a link with a short status call and drops one that does not answer", async () => {
    env = await startLink();
    const { app } = await pairedApp(env.url, env.pairing);
    app.handler = (method) => (method === "status" ? { ok: true, result: stateFor(CHANNELS[0]!, "playing", "inactive") } : null);
    const seen: AppState[] = [];
    env.link.on("state", (state: AppState) => seen.push(state));
    const fresh = await env.link.checkAlive(500);
    expect(fresh?.foreground).toBe("inactive");
    expect(env.link.state?.foreground).toBe("inactive");
    expect(seen).toHaveLength(1);

    // An app error still proves the link is alive.
    app.handler = () => ({ ok: false, error: { code: "unsupported", message: "?" } });
    expect((await env.link.checkAlive(500))?.foreground).toBe("inactive");
    expect(env.link.isConnected).toBe(true);

    let disconnected = false;
    env.link.once("disconnected", () => (disconnected = true));
    app.handler = () => null;
    expect(await env.link.checkAlive(100)).toBeNull();
    expect(disconnected).toBe(true);
    expect(env.link.isConnected).toBe(false);
    expect(await env.link.checkAlive(100)).toBeNull();
  });

  it("waits for the app to report itself in front, also across a replaced connection", async () => {
    env = await startLink();
    const { app, token } = await pairedApp(env.url, env.pairing);
    app.send({ type: "event", event: "state", data: stateFor(null, "idle", "active") });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const since = Date.now() + 1;
    await new Promise((resolve) => setTimeout(resolve, 5));
    // A state from before `since` does not count, and neither does a covered one.
    const waiting = env.link.waitForForeground(2_000, since);
    app.send({ type: "event", event: "state", data: stateFor(null, "idle", "inactive") });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const replacement = await FakeApp.connect(env.url);
    await replacement.hello(token);
    replacement.send({ type: "event", event: "state", data: stateFor(null, "idle", "active") });
    expect(await waiting).toMatchObject({ inFront: true, state: { foreground: "active" } });

    const old = env.link.waitForForeground(2_000, Date.now() + 1);
    await new Promise((resolve) => setTimeout(resolve, 5));
    replacement.send({ type: "event", event: "state", data: stateFor(null, "idle", null) });
    expect((await old).inFront).toBeNull();

    expect((await env.link.waitForForeground(50, Date.now() + 1)).inFront).toBe(false);
  });

  it("only serves the /app path", async () => {
    env = await startLink();
    const error = await new Promise<Error>((resolve) => {
      const socket = new WebSocket(`ws://127.0.0.1:${env.port}/other`);
      socket.once("error", resolve);
    });
    expect(error.message).toContain("404");
    const response = await fetch(`http://127.0.0.1:${env.port}/app`);
    expect(response.status).toBe(404);
  });
});

describe("AppLink: pairing approved by the owner", () => {
  let env: Awaited<ReturnType<typeof startLink>>;
  afterEach(async () => env?.close());

  it("keeps the TV waiting past the handshake timeout and connects it once approved", async () => {
    env = await startLink({ authTimeoutMs: 100, pairPollMs: 20 });
    const app = await FakeApp.connect(env.url);
    app.send({ type: "pair_request", protocol: 1, deviceName: "Living Room", platform: "tvOS" });
    const offer = await app.next((message) => message.type === "pairing_code");
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(app.closeCode).toBeNull();
    expect(env.link.isConnected).toBe(false);

    expect(env.pairing.approve(offer.code).ok).toBe(true);
    const paired = await app.next((message) => message.type === "paired");
    expect(env.link.isConnected).toBe(true);
    expect(env.link.connection?.deviceName).toBe("Living Room");
    app.handler = () => ({ ok: true, result: { ok: 1 } });
    expect(await env.link.request("status")).toEqual({ ok: 1 });

    app.close();
    await app.closed();
    const again = await FakeApp.connect(env.url);
    expect(await again.hello(paired.token)).toMatchObject({ type: "welcome" });
  });

  it("drops the request when the TV gives up", async () => {
    env = await startLink({ pairPollMs: 20 });
    const app = await FakeApp.connect(env.url);
    app.send({ type: "pair_request", protocol: 1, deviceName: "Living Room" });
    const offer = await app.next((message) => message.type === "pairing_code");
    app.close();
    await app.closed();
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(env.pairing.pendingApprovals()).toEqual([]);
    expect(env.pairing.approve(offer.code).ok).toBe(false);
  });
});
