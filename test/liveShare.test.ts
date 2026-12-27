import { request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  LiveShareHub,
  LiveShareService,
  MAX_SEGMENT_BYTES,
  MAX_STORED_BYTES,
  MAX_STORED_SEGMENTS,
  liveUrls,
  parseRange,
  startLiveViewerServer,
  type LiveShareOptions,
  type SegmentMeta,
} from "../src/liveShare.js";
import type { AppState, LiveShareStatus } from "../src/protocol.js";
import { CHANNELS, FakeApp, INTERNAL_STREAM, delay, pairedApp, startLink, stateFor } from "./helpers.js";

function meta(sequence: number, overrides: Partial<SegmentMeta> = {}): SegmentMeta {
  return { share: "share-a", sequence, duration: 6, discontinuity: false, ...overrides };
}

function bytes(label: string, size = 188): Buffer {
  const buffer = Buffer.alloc(size, 0x47);
  buffer.write(label, 1);
  return buffer;
}

function playlistLines(playlist: string | null): string[] {
  return (playlist ?? "").trim().split("\n");
}

function tag(playlist: string | null, name: string): string | undefined {
  return playlistLines(playlist)
    .find((line) => line.startsWith(`${name}:`))
    ?.slice(name.length + 1);
}

describe("LiveShareHub", () => {
  it("serves a live MPEG-TS playlist with the newest six segments", () => {
    const hub = new LiveShareHub();
    expect(hub.playlist()).toBeNull();
    for (let sequence = 100; sequence < 109; sequence += 1) hub.ingest(meta(sequence, { duration: 5.96 }), bytes(`s${sequence}`));
    const playlist = hub.playlist();
    const lines = playlistLines(playlist);
    expect(lines[0]).toBe("#EXTM3U");
    expect(tag(playlist, "#EXT-X-VERSION")).toBe("3");
    expect(tag(playlist, "#EXT-X-TARGETDURATION")).toBe("6");
    // Nine received, eight stored, six listed: the bridge numbers them itself from 0.
    expect(hub.segmentCount).toBe(MAX_STORED_SEGMENTS);
    expect(tag(playlist, "#EXT-X-MEDIA-SEQUENCE")).toBe("3");
    expect(tag(playlist, "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("0");
    expect(lines.filter((line) => line.startsWith("#EXTINF:5.960,"))).toHaveLength(6);
    expect(lines.filter((line) => line.endsWith(".ts"))).toEqual(["seg/3.ts", "seg/4.ts", "seg/5.ts", "seg/6.ts", "seg/7.ts", "seg/8.ts"]);
    expect(playlist).not.toContain("#EXT-X-ENDLIST");
    expect(hub.segment(1)?.toString()).toContain("s101");
    expect(hub.segment(0)).toBeUndefined();
  });

  it("ignores duplicates and marks a gap as a discontinuity", () => {
    const hub = new LiveShareHub();
    expect(hub.ingest(meta(10), bytes("a"))).toBe("accepted");
    expect(hub.ingest(meta(10), bytes("again"))).toBe("duplicate");
    expect(hub.ingest(meta(9), bytes("older"))).toBe("duplicate");
    expect(hub.ingest(meta(11), bytes("b"))).toBe("accepted");
    expect(hub.ingest(meta(14), bytes("after gap"))).toBe("accepted");
    // The app may restart numbering after a reconnect and says so.
    expect(hub.ingest(meta(3, { discontinuity: true }), bytes("renumbered"))).toBe("accepted");
    const lines = playlistLines(hub.playlist());
    expect(lines.filter((line) => line === "#EXT-X-DISCONTINUITY")).toHaveLength(2);
    expect(lines.slice(-6)).toEqual([
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:6.000,",
      "seg/2.ts",
      "#EXT-X-DISCONTINUITY",
      "#EXTINF:6.000,",
      "seg/3.ts",
    ]);
  });

  it("starts a channel change with a cleared window and a discontinuity", () => {
    const hub = new LiveShareHub();
    for (let sequence = 0; sequence < 4; sequence += 1) hub.ingest(meta(sequence), bytes("a"));
    hub.ingest(meta(500, { share: "share-b", duration: 10 }), bytes("b"));
    const playlist = hub.playlist();
    expect(hub.segmentCount).toBe(1);
    expect(tag(playlist, "#EXT-X-MEDIA-SEQUENCE")).toBe("4");
    expect(tag(playlist, "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("0");
    expect(tag(playlist, "#EXT-X-TARGETDURATION")).toBe("10");
    expect(playlistLines(playlist).slice(-3)).toEqual(["#EXT-X-DISCONTINUITY", "#EXTINF:10.000,", "seg/4.ts"]);
  });

  it("counts discontinuities that left the playlist in EXT-X-DISCONTINUITY-SEQUENCE", () => {
    const hub = new LiveShareHub();
    hub.ingest(meta(0), bytes("a"));
    hub.ingest(meta(0, { share: "share-b" }), bytes("b0"));
    for (let sequence = 1; sequence < 6; sequence += 1) hub.ingest(meta(sequence, { share: "share-b" }), bytes("b"));
    expect(tag(hub.playlist(), "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("0");
    // The discontinuity segment is still stored but no longer listed.
    hub.ingest(meta(6, { share: "share-b" }), bytes("b6"));
    expect(tag(hub.playlist(), "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("1");
    expect(hub.playlist()).not.toContain("#EXT-X-DISCONTINUITY\n");
    for (let sequence = 7; sequence < 12; sequence += 1) hub.ingest(meta(sequence, { share: "share-b" }), bytes("b"));
    expect(tag(hub.playlist(), "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("1");
    // Clearing on stop keeps both counters moving forward.
    hub.clear();
    expect(hub.playlist()).toBeNull();
    hub.ingest(meta(0, { share: "share-c" }), bytes("c"));
    expect(tag(hub.playlist(), "#EXT-X-MEDIA-SEQUENCE")).toBe("13");
    expect(tag(hub.playlist(), "#EXT-X-DISCONTINUITY-SEQUENCE")).toBe("1");
    expect(hub.playlist()).toContain("#EXT-X-DISCONTINUITY\n");
  });

  it("keeps at most 160 MB and drops the oldest segments first", () => {
    const hub = new LiveShareHub();
    const big = 30 * 1024 * 1024;
    for (let sequence = 0; sequence < 7; sequence += 1) hub.ingest(meta(sequence), Buffer.alloc(big, sequence));
    expect(hub.storedBytes).toBeLessThanOrEqual(MAX_STORED_BYTES);
    expect(hub.segmentCount).toBe(5);
    expect(hub.segment(1)).toBeUndefined();
    expect(hub.segment(6)?.[0]).toBe(6);
  });

  it("clears a window that stopped receiving segments", () => {
    let now = 1_000;
    const hub = new LiveShareHub(() => now);
    hub.ingest(meta(0), bytes("a"));
    now += 30_000;
    expect(hub.clearIfStale(60_000)).toBe(false);
    now += 31_000;
    expect(hub.clearIfStale(60_000)).toBe(true);
    expect(hub.playlist()).toBeNull();
  });
});

describe("parseRange", () => {
  it("understands single byte ranges", () => {
    expect(parseRange(undefined, 100)).toBeNull();
    expect(parseRange("bytes=0-9", 100)).toEqual({ start: 0, end: 9 });
    expect(parseRange("bytes=90-", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-10", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=50-500", 100)).toEqual({ start: 50, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("invalid");
    expect(parseRange("bytes=0-1,4-5", 100)).toBe("invalid");
  });
});

const AVAILABLE: LiveShareStatus = { enabled: true, available: true, reason: null };

function sharingState(channel = CHANNELS[0]!, liveShare: LiveShareStatus | null = AVAILABLE): AppState {
  const state = stateFor(channel, "playing");
  return liveShare ? { ...state, liveShare } : state;
}

describe("live share over HTTP", () => {
  let env: Awaited<ReturnType<typeof startLink>> | undefined;
  let viewer: Server | undefined;
  let service: LiveShareService | undefined;

  afterEach(async () => {
    service?.dispose();
    if (viewer) {
      viewer.closeAllConnections();
      await new Promise<void>((resolve) => viewer!.close(() => resolve()));
    }
    await env?.close();
    viewer = undefined;
    service = undefined;
    env = undefined;
  });

  async function start(options: Partial<LiveShareOptions> = {}) {
    env = await startLink();
    const token = env.store.ensureLiveToken();
    service = new LiveShareService(env.link, { viewerIdleMs: 30_000, longPollMs: 2_000, staleMs: 60_000, ...options });
    const started = await startLiveViewerServer({
      host: "127.0.0.1",
      port: 0,
      token: () => env!.store.liveToken(),
      service,
    });
    viewer = started.server;
    const urls = liveUrls("127.0.0.1", started.port, token);
    const base = urls.playlist.replace(/index\.m3u8$/, "");
    return { token, urls, base, ingestUrl: `http://127.0.0.1:${env.port}/app/live/segments`, viewerPort: started.port };
  }

  /** A paired, connected FakeApp that answers set_live_viewers and reports a playing channel. */
  async function connectApp(state: AppState = sharingState()) {
    const { app, token } = await pairedApp(env!.url, env!.pairing);
    const viewerSignals: boolean[] = [];
    app.handler = (method, params) => {
      if (method === "set_live_viewers") {
        viewerSignals.push(params.active === true);
        return { ok: true, result: { active: params.active === true, sharing: params.active === true, reason: null } };
      }
      return null;
    };
    app.send({ type: "event", event: "state", data: state });
    await env!.link.waitForState(() => true, 1_000);
    return { app, deviceToken: token, viewerSignals };
  }

  function upload(url: string, token: string | null, headers: Record<string, string>, body: Buffer) {
    return fetch(url, {
      method: "POST",
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        "content-type": "video/mp2t",
        ...headers,
      },
      body,
    });
  }

  function segmentHeaders(sequence: number, share = "3F2504E0-4F89-11D3-9A0C-0305E82C3301", discontinuity = "0") {
    return {
      "x-ippytv-share": share,
      "x-ippytv-sequence": String(sequence),
      "x-ippytv-duration": "6.0",
      "x-ippytv-discontinuity": discontinuity,
    };
  }

  it("answers 404 without the right token", async () => {
    const { viewerPort, urls } = await start();
    for (const path of ["/live/wrong/index.m3u8", "/live//index.m3u8", "/live/index.m3u8", "/index.m3u8", "/live/wrong/status.json"]) {
      const response = await fetch(`http://127.0.0.1:${viewerPort}${path}`);
      expect(response.status).toBe(404);
    }
    expect((await fetch(urls.status)).status).toBe(200);
  });

  it("answers 503 with Retry-After while nothing plays", async () => {
    const { urls } = await start();
    const offline = await fetch(urls.playlist);
    expect(offline.status).toBe(503);
    expect(offline.headers.get("retry-after")).toBe("5");
    expect(offline.headers.get("access-control-allow-origin")).toBe("*");
    const status = (await (await fetch(urls.status)).json()) as any;
    expect(status).toMatchObject({ connected: false, playing: false, video: { available: false, reason: "not_connected" } });

    await connectApp(stateFor(null, "idle"));
    const idle = await fetch(urls.playlist);
    expect(idle.status).toBe(503);
  });

  it("long-polls the first playlist until the app sends a segment, then serves identical bytes with ranges and CORS", async () => {
    const { urls, base, ingestUrl } = await start();
    const { app, deviceToken, viewerSignals } = await connectApp();
    const segment = bytes("first segment", 188 * 50);
    app.handler = (method, params) => {
      if (method !== "set_live_viewers") return null;
      viewerSignals.push(params.active === true);
      // Like the app: hearing about a viewer sends the ring buffer first.
      void upload(ingestUrl, deviceToken, segmentHeaders(41), segment);
      return { ok: true, result: { active: true, sharing: true, reason: null } };
    };

    const response = await fetch(urls.playlist);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/vnd.apple.mpegurl");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const playlist = await response.text();
    expect(playlist).toContain("seg/0.ts");
    expect(viewerSignals).toEqual([true]);

    const full = await fetch(`${base}seg/0.ts`);
    expect(full.status).toBe(200);
    expect(full.headers.get("content-type")).toBe("video/mp2t");
    expect(Buffer.from(await full.arrayBuffer()).equals(segment)).toBe(true);

    const partial = await fetch(`${base}seg/0.ts`, { headers: { range: "bytes=10-19" } });
    expect(partial.status).toBe(206);
    expect(partial.headers.get("content-range")).toBe(`bytes 10-19/${segment.length}`);
    expect(Buffer.from(await partial.arrayBuffer()).equals(segment.subarray(10, 20))).toBe(true);

    const preflight = await fetch(urls.playlist, { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).toContain("Range");

    expect((await fetch(`${base}seg/99.ts`)).status).toBe(404);
  });

  it("answers 503 after the long poll when no segment arrives", async () => {
    const { urls } = await start({ longPollMs: 150 });
    await connectApp();
    const started = Date.now();
    const response = await fetch(urls.playlist);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it("reports status without stream URLs or tokens", async () => {
    const { urls, token } = await start();
    const { deviceToken } = await connectApp({
      ...sharingState(),
      playback: { ...sharingState().playback, statusText: `Error at ${INTERNAL_STREAM}` },
    });
    const response = await fetch(urls.status);
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    const text = await response.text();
    const status = JSON.parse(text);
    expect(status).toMatchObject({
      connected: true,
      playing: true,
      state: "playing",
      channel: { id: CHANNELS[0]!.id, name: "DR1", number: 1, group: "Nordic" },
      now: { title: "TV Avisen" },
      next: null,
      video: { available: true, reason: null, viewers: false, ready: false },
    });
    expect(Object.keys(status.channel).sort()).toEqual(["group", "id", "name", "number"]);
    expect(text).not.toContain(token);
    expect(text).not.toContain(deviceToken);
    expect(text).not.toContain("provider.example");
    expect(text).not.toMatch(/https?:\/\//);
  });

  it("reports the app's reason and app_outdated", async () => {
    const { urls } = await start();
    const { app } = await connectApp(sharingState(CHANNELS[0], { enabled: true, available: false, reason: "compatibility_engine" }));
    expect(((await (await fetch(urls.status)).json()) as any).video).toMatchObject({ available: false, reason: "compatibility_engine" });
    app.send({ type: "event", event: "state", data: sharingState(CHANNELS[0], null) });
    await env!.link.waitForState((state) => !state.liveShare, 1_000);
    expect(((await (await fetch(urls.status)).json()) as any).video.reason).toBe("app_outdated");
  });

  it("accepts segments only from the connected paired device while someone watches", async () => {
    const { urls, base, ingestUrl } = await start();
    const segment = bytes("ingested", 188 * 4);

    expect((await upload(ingestUrl, null, segmentHeaders(1), segment)).status).toBe(401);
    expect((await upload(ingestUrl, "x".repeat(43), segmentHeaders(1), segment)).status).toBe(401);

    // A paired device that is not connected.
    const { app: first, token: firstToken } = await pairedApp(env!.url, env!.pairing);
    first.close();
    await first.closed();
    await delay(20);
    expect((await upload(ingestUrl, firstToken, segmentHeaders(1), segment)).status).toBe(409);

    const { deviceToken } = await connectApp();
    // Connected, but nobody watches yet.
    expect((await upload(ingestUrl, deviceToken, segmentHeaders(1), segment)).status).toBe(409);
    service!.viewerSeen();

    expect((await upload(ingestUrl, deviceToken, { ...segmentHeaders(1), "x-ippytv-duration": "nope" }, segment)).status).toBe(400);
    expect((await upload(ingestUrl, deviceToken, { ...segmentHeaders(1), "x-ippytv-share": "../etc" }, segment)).status).toBe(400);
    expect((await upload(ingestUrl, deviceToken, { ...segmentHeaders(1), "x-ippytv-sequence": "-1" }, segment)).status).toBe(400);
    expect((await upload(ingestUrl, deviceToken, segmentHeaders(1), Buffer.alloc(0))).status).toBe(400);
    expect((await fetch(ingestUrl)).status).toBe(405);

    const tooLarge = await new Promise<number>((resolve, reject) => {
      const request = httpRequest(
        ingestUrl,
        {
          method: "POST",
          headers: { authorization: `Bearer ${deviceToken}`, ...segmentHeaders(2), "content-length": String(MAX_SEGMENT_BYTES + 1) },
        },
        (response) => resolve(response.statusCode ?? 0),
      );
      request.on("error", reject);
      request.write(Buffer.alloc(1024));
    });
    expect(tooLarge).toBe(413);

    const accepted = await upload(ingestUrl, deviceToken, segmentHeaders(1), segment);
    expect(accepted.status).toBe(204);
    expect(accepted.headers.get("x-ippytv-ingest")).toBe("accepted");
    const duplicate = await upload(ingestUrl, deviceToken, segmentHeaders(1), segment);
    expect(duplicate.headers.get("x-ippytv-ingest")).toBe("duplicate");

    const playlist = await (await fetch(urls.playlist)).text();
    expect(playlist).toContain("seg/0.ts");
    expect(Buffer.from(await (await fetch(`${base}seg/0.ts`)).arrayBuffer()).equals(segment)).toBe(true);
  });

  it("clears the window on channel change, stop and disconnect", async () => {
    const { urls, ingestUrl } = await start();
    const { app, deviceToken } = await connectApp();
    service!.viewerSeen();
    expect((await upload(ingestUrl, deviceToken, segmentHeaders(1), bytes("dr1"))).status).toBe(204);
    expect((await fetch(urls.playlist)).status).toBe(200);

    app.send({ type: "event", event: "state", data: sharingState(CHANNELS[1]) });
    await env!.link.waitForState((state) => state.playback.channel?.id === CHANNELS[1]!.id, 1_000);
    expect(service!.hub.segmentCount).toBe(0);

    expect((await upload(ingestUrl, deviceToken, segmentHeaders(7, "share-b"), bytes("nrk1"))).status).toBe(204);
    const afterChange = await (await fetch(urls.playlist)).text();
    expect(tag(afterChange, "#EXT-X-MEDIA-SEQUENCE")).toBe("1");
    expect(afterChange).toContain("#EXT-X-DISCONTINUITY\n#EXTINF:6.000,\nseg/1.ts");

    app.send({ type: "event", event: "state", data: { ...stateFor(null, "idle"), liveShare: { enabled: true, available: false, reason: "not_playing" } } });
    await env!.link.waitForState((state) => state.playback.channel === null, 1_000);
    const stopped = await fetch(urls.playlist);
    expect(stopped.status).toBe(503);
    expect(((await (await fetch(urls.status)).json()) as any)).toMatchObject({ playing: false, video: { reason: "not_playing" } });

    app.send({ type: "event", event: "state", data: sharingState() });
    await env!.link.waitForState((state) => state.playback.channel !== null, 1_000);
    expect((await upload(ingestUrl, deviceToken, segmentHeaders(2, "share-c"), bytes("again"))).status).toBe(204);
    app.close();
    await app.closed();
    await delay(30);
    expect(service!.hub.segmentCount).toBe(0);
    expect((await fetch(urls.playlist)).status).toBe(503);
  });

  it("tells the app about viewers, withdraws after the idle time and repeats it after a reconnect", async () => {
    const { urls } = await start({ viewerIdleMs: 250, longPollMs: 50 });
    const { app, deviceToken, viewerSignals } = await connectApp();
    await fetch(urls.status);
    expect(viewerSignals).toEqual([]);

    await fetch(urls.playlist);
    await fetch(urls.playlist);
    await delay(20);
    expect(viewerSignals).toEqual([true]);
    expect(((await (await fetch(urls.status)).json()) as any).video.viewers).toBe(true);

    // A reconnect while someone watches tells the new connection at once.
    app.close();
    await app.closed();
    const again = await FakeApp.connect(env!.url);
    const signals: boolean[] = [];
    again.handler = (method, params) => {
      if (method !== "set_live_viewers") return null;
      signals.push(params.active === true);
      return { ok: true, result: { active: params.active === true, sharing: false, reason: "not_playing" } };
    };
    expect(await again.hello(deviceToken)).toMatchObject({ type: "welcome" });
    await delay(50);
    expect(signals).toEqual([true]);

    await delay(350);
    expect(signals).toEqual([true, false]);
    expect(service!.viewersActive).toBe(false);
  });

  it("marks an app that does not know set_live_viewers as outdated", async () => {
    const { urls } = await start({ longPollMs: 50 });
    const { app } = await connectApp();
    app.handler = (method) =>
      method === "set_live_viewers" ? { ok: false, error: { code: "unsupported", message: "Unknown method" } } : null;
    await fetch(urls.playlist);
    await delay(30);
    const status = (await (await fetch(urls.status)).json()) as any;
    expect(status.video).toMatchObject({ available: false, reason: "app_outdated" });
    expect((await fetch(urls.playlist)).headers.get("retry-after")).toBe("5");
  });

  it("stops accepting the old token as soon as it is rotated", async () => {
    const { urls, token } = await start();
    expect((await fetch(urls.status)).status).toBe(200);
    const rotated = env!.store.rotateLiveToken();
    expect(rotated).not.toBe(token);
    expect(Buffer.from(rotated, "base64url")).toHaveLength(32);
    expect((await fetch(urls.status)).status).toBe(404);
    expect((await fetch(urls.status.replace(encodeURIComponent(token), rotated))).status).toBe(200);
    // The rest of the state survives the rotation.
    expect(env!.store.read().liveToken).toBe(rotated);
  });
});
