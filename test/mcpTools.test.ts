import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it } from "vitest";
import { AppleTVController } from "../src/appleTV.js";
import { AssistantActivity } from "../src/assistantActivity.js";
import type { AppLinkOptions } from "../src/appLink.js";
import { createMcpServer, SERVER_INSTRUCTIONS } from "../src/mcpServer.js";
import type { AppForeground, Channel, ChannelCandidate, ProbeResult } from "../src/protocol.js";
import { fakeRunner } from "./fakeRunner.js";
import {
  CHANNELS,
  FakeApp,
  INTERNAL_STREAM,
  SECRET_PASS,
  SECRET_USER,
  delay,
  pairedApp,
  startLink,
  stateFor,
  stateFor as baseStateFor,
  type Message,
} from "./helpers.js";

const EXPECTED_TOOLS = [
  "appletv_open_ippytv",
  "appletv_power",
  "appletv_remote",
  "ippytv_approve_device",
  "ippytv_create_pairing_code",
  "ippytv_diagnose_channel",
  "ippytv_find_alternatives",
  "ippytv_get_guide",
  "ippytv_list_channels",
  "ippytv_list_groups",
  "ippytv_list_profiles",
  "ippytv_play_channel",
  "ippytv_playback",
  "ippytv_probe_channels",
  "ippytv_refresh_library",
  "ippytv_screenshot",
  "ippytv_search_channels",
  "ippytv_set_favorite",
  "ippytv_show_message",
  "ippytv_status",
  "ippytv_switch_profile",
  "ippytv_working_done",
  "ippytv_working_start",
];

// A tiny valid JPEG header is enough: the bridge never decodes the image.
const JPEG_BASE64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]).toString("base64");

/** Answers like IPPYTV; deliberately leaks one internal URL to exercise the sanitizer. */
function ippytvHandler(
  app: FakeApp,
  playOutcome: "playing" | "failed" | "silent" = "playing",
  foreground: () => AppForeground | null = () => "active",
) {
  let current: Channel | null = null;
  const stateFor = (channel: Channel | null, playback: Parameters<typeof baseStateFor>[1]) =>
    baseStateFor(channel, playback, foreground());
  let paused = false;
  const find = (value: string) =>
    CHANNELS.find((channel) => channel.id === value || channel.name.toLowerCase() === value.toLowerCase());
  return (method: string, params: Message) => {
    switch (method) {
      case "list_groups":
        return { ok: true as const, result: { totalChannels: 2, favoritesCount: 1, recentCount: 0, groups: [{ name: "Nordic", channelCount: 2 }] } };
      case "list_channels":
        return {
          ok: true as const,
          result: { section: params.section, total: 2, offset: params.offset, channels: CHANNELS, debugLogo: INTERNAL_STREAM },
        };
      case "search_channels":
        return { ok: true as const, result: { query: params.query, total: 1, channels: [CHANNELS[0]] } };
      case "get_guide": {
        const channel = find(String(params.channel));
        if (!channel) return { ok: false as const, error: { code: "not_found", message: "Channel not found." } };
        return { ok: true as const, result: { channel, now: channel.now, next: null, guideAvailable: true } };
      }
      case "play_channel": {
        const channel = find(String(params.channel));
        if (!channel) return { ok: false as const, error: { code: "not_found", message: "Channel not found." } };
        current = channel;
        setTimeout(() => app.send({ type: "event", event: "state", data: stateFor(channel, "connecting") }), 10);
        if (playOutcome !== "silent") {
          setTimeout(() => app.send({ type: "event", event: "state", data: stateFor(channel, playOutcome) }), 40);
        }
        return { ok: true as const, result: { channel, state: stateFor(channel, "connecting") } };
      }
      case "playback": {
        if (!current) return { ok: false as const, error: { code: "not_playing", message: "No channel is playing." } };
        if (params.action === "pause") paused = true;
        if (params.action === "play") paused = false;
        return { ok: true as const, result: { action: params.action, state: stateFor(current, paused ? "paused" : "playing") } };
      }
      case "screenshot":
        return {
          ok: true as const,
          result: {
            mimeType: "image/jpeg",
            data: JPEG_BASE64,
            width: params.maxWidth,
            height: 720,
            screen: "player",
            videoIncluded: true,
            videoReason: null,
            ...(foreground() ? { foreground: foreground() } : {}),
          },
        };
      case "status":
        return { ok: true as const, result: stateFor(current, current ? (paused ? "paused" : "playing") : "idle") };
      default:
        return { ok: false as const, error: { code: "unsupported", message: "Unknown method." } };
    }
  };
}

async function setup(
  options: {
    appleTV?: string;
    respond?: Parameters<typeof fakeRunner>[0];
    activity?: AssistantActivity;
    link?: Partial<AppLinkOptions>;
  } = {},
) {
  const env = await startLink({ pairPollMs: 20, ...options.link }, options.activity);
  const fake = fakeRunner(options.respond);
  const appleTV = new AppleTVController({ target: options.appleTV, runner: fake.runner });
  const server = createMcpServer({
    appLink: env.link,
    appleTV,
    pairing: env.pairing,
    timeouts: { playConfirmMs: 400, appConnectMs: 600, launchRetryDelayMs: 10, approveConnectMs: 2_000, frontMs: 300, aliveMs: 300 },
  });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  const responses: string[] = [];
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
    responses.push(JSON.stringify(result));
    return result;
  };
  return {
    env,
    fake,
    call,
    responses,
    async close() {
      await client.close();
      await server.close();
      await env.close();
    },
  };
}

const text = (result: CallToolResult) =>
  result.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
const data = (result: CallToolResult) => JSON.parse(text(result));

describe("MCP tools", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    // Defense in depth: nothing that reaches the MCP client may carry a URL or credentials.
    for (const response of ctx?.responses ?? []) {
      expect(response).not.toMatch(/https?:\/\//);
      expect(response).not.toContain(SECRET_USER);
      expect(response).not.toContain(SECRET_PASS);
    }
    await ctx?.close();
  });

  it("registers all tools", async () => {
    ctx = await setup();
    const client = new Client({ name: "t", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    const server = createMcpServer({ appLink: ctx.env.link, appleTV: new AppleTVController({ target: undefined }), pairing: ctx.env.pairing });
    await Promise.all([server.connect(b), client.connect(a)]);
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(EXPECTED_TOOLS);
    expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
    expect(SERVER_INSTRUCTIONS).toContain("ippytv_working_start");
    expect(SERVER_INSTRUCTIONS).toContain("ippytv_working_done");
    const start = tools.find((tool) => tool.name === "ippytv_working_start");
    expect(start?.description).toContain("FIRST");
    expect(start?.description).toContain("ippytv_working_done");
    expect(tools.find((tool) => tool.name === "ippytv_working_done")?.description).toContain("LAST");
    // The assistant is told when to write on the TV and what to say.
    expect(SERVER_INSTRUCTIONS).toContain("ippytv_show_message");
    const message = tools.find((tool) => tool.name === "ippytv_show_message")?.description ?? "";
    expect(message).toContain("After you have put something on");
    expect(message).toContain("ONE short message");
    expect(message).toContain("what is on");
    expect(message).toContain("why this one");
    expect(message).toContain("at most 140");
    expect(message).toContain("user's language");
    expect(message).toContain("No ids, URLs");
    expect(message).not.toMatch(/sport|football|match|premier|league|pay/i);
    expect(tools.find((tool) => tool.name === "ippytv_play_channel")?.description).toContain("ippytv_show_message");
    expect(tools.find((tool) => tool.name === "ippytv_find_alternatives")?.description).toContain("ippytv_show_message");
    const diagnose = tools.find((tool) => tool.name === "ippytv_diagnose_channel")?.description ?? "";
    expect(diagnose).toContain("A/V sync");
    expect(diagnose).toContain("out_of_sync");
    expect(diagnose).toContain("`report`");
    expect(diagnose).toContain("without arguments");
    await client.close();
  });

  it("explains how to connect when the app is not connected and never wakes the TV for reads", async () => {
    ctx = await setup({ appleTV: "10.0.0.2", respond: () => ({ stdout: "PowerState.Off" }) });
    for (const [name, args] of [
      ["ippytv_list_groups", {}],
      ["ippytv_list_channels", {}],
      ["ippytv_search_channels", { query: "dr" }],
      ["ippytv_get_guide", { channel: "DR1" }],
      ["ippytv_screenshot", {}],
    ] as const) {
      const result = await ctx.call(name, args);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain("IPPYTV is not connected to the bridge");
      expect(text(result)).toContain("Fjernstyring");
      expect(text(result)).toContain("appletv_open_ippytv");
    }
    const status = data(await ctx.call("ippytv_status"));
    expect(status.bridge).toMatchObject({ appConnected: false, appleTVConfigured: true, appleTVPower: "off" });
    expect(status.app).toBeNull();
    expect(ctx.fake.commands()).toEqual(["power_state"]);
  });

  it("lists, searches and reads the guide through the app with URLs stripped", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app);
    app.send({ type: "event", event: "state", data: stateFor(null, "idle") });

    const groups = data(await ctx.call("ippytv_list_groups"));
    expect(groups.groups[0]).toEqual({ name: "Nordic", channelCount: 2 });

    const list = data(await ctx.call("ippytv_list_channels", { section: "favorites", limit: 10 }));
    expect(list.channels[0]).toMatchObject({ id: CHANNELS[0]!.id, number: 1, name: "DR1", group: "Nordic", isFavorite: true });
    expect(list.channels[0].now.title).toBe("TV Avisen");
    expect(list.debugLogo).toBe("[hidden address]");
    expect(list.section).toBe("favorites");

    const search = data(await ctx.call("ippytv_search_channels", { query: "dr" }));
    expect(search.channels).toHaveLength(1);

    const guide = data(await ctx.call("ippytv_get_guide", { channel: "DR1" }));
    expect(guide.now).toMatchObject({ title: "TV Avisen", start: "2026-12-05T18:30:00Z", end: "2026-12-05T19:00:00Z" });

    const missing = await ctx.call("ippytv_get_guide", { channel: "No such channel" });
    expect(missing.isError).toBe(true);
    expect(text(missing)).toBe("Channel not found.");

    const status = data(await ctx.call("ippytv_status"));
    expect(status.bridge).toMatchObject({ appConnected: true, device: { name: "Living Room" } });
    expect(status.app.profileName).toBe("Home");
  });

  it("rejects out-of-range limits before they reach the app", async () => {
    ctx = await setup();
    const result = await ctx.call("ippytv_list_channels", { limit: 500 });
    expect(result.isError).toBe(true);
  });

  it("plays a channel on a connected app and confirms it from the state event", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app);
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(result).toMatchObject({ confirmed: true, via: "app", channel: { id: CHANNELS[0]!.id } });
    expect(result.state.playback.state).toBe("playing");
    expect(ctx.fake.calls).toHaveLength(0);
  });

  it("reports failed playback honestly", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app, "failed");
    const result = await ctx.call("ippytv_play_channel", { channel: "DR1" });
    expect(result.isError).toBe(true);
    expect(data(result)).toMatchObject({ confirmed: false });
    expect(data(result).message).toContain("could not play");
  });

  it("does not claim success when playback is never confirmed", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app, "silent");
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(result.confirmed).toBe(false);
    expect(result.message).toContain("not confirmed yet");
  });

  it("wakes the Apple TV, opens the deep link and confirms once the app connects", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { code } = ctx.env.pairing.createCode();
    // Pair a device first, then disconnect it, like an app that is closed.
    const first = await FakeApp.connect(ctx.env.url);
    const paired = await first.pair(code);
    first.close();
    await first.closed();
    await delay(20);

    let reconnect: Promise<void> | null = null;
    const fake = ctx.fake;
    // When pyatv launches the link, IPPYTV starts and connects with its token.
    const watcher = setInterval(() => {
      if (!reconnect && fake.commands().some((command) => command?.startsWith("launch_app="))) {
        reconnect = (async () => {
          const app = await FakeApp.connect(ctx.env.url);
          app.handler = ippytvHandler(app);
          await app.hello(paired.token);
        })();
      }
    }, 5);
    const result = data(await ctx.call("ippytv_play_channel", { channel: CHANNELS[0]!.id }));
    clearInterval(watcher);
    expect(fake.commands()).toEqual(["turn_on", `launch_app=ippytv://play?channel=${CHANNELS[0]!.id}`]);
    expect(result).toMatchObject({ confirmed: true, via: "apple_tv_and_app" });
  });

  it("says the command cannot be confirmed when the app never connects", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const result = data(await ctx.call("ippytv_play_channel", { channel: "NRK1, Oslo" }));
    expect(ctx.fake.commands()).toEqual(["turn_on", "launch_app=ippytv://play?name=NRK1%2C%20Oslo"]);
    expect(result.confirmed).toBe(false);
    expect(result.message).toContain("cannot be confirmed");
  });

  it("explains that nothing can start a channel without app or Apple TV", async () => {
    ctx = await setup();
    const result = await ctx.call("ippytv_play_channel", { channel: "DR1" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("IPPYTV_APPLETV");
  });

  it("controls playback through the app, and falls back to remote keys without it", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const offline = data(await ctx.call("ippytv_playback", { action: "back" }));
    expect(offline).toMatchObject({ via: "apple_tv", confirmed: false });
    expect(ctx.fake.commands()).toEqual(["menu"]);
    const stop = await ctx.call("ippytv_playback", { action: "stop" });
    expect(stop.isError).toBe(true);

    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app);
    const notPlaying = await ctx.call("ippytv_playback", { action: "pause" });
    expect(text(notPlaying)).toBe("No channel is playing.");
    await ctx.call("ippytv_play_channel", { channel: "DR1" });
    const paused = data(await ctx.call("ippytv_playback", { action: "pause" }));
    expect(paused.state.playback.state).toBe("paused");
    expect(ctx.fake.commands()).toEqual(["menu"]);
  });

  it("returns a screenshot as JPEG image content with metadata", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app);
    const result = await ctx.call("ippytv_screenshot", { max_width: 960 });
    expect(result.content[0]).toEqual({ type: "image", mimeType: "image/jpeg", data: JPEG_BASE64 });
    expect(JSON.parse((result.content[1] as { text: string }).text)).toEqual({
      width: 960,
      height: 720,
      screen: "player",
      videoIncluded: true,
      videoReason: null,
      foreground: "active",
      tv: { onScreen: true, showing: "ippytv", message: "IPPYTV is in front on the TV." },
    });
    expect(result.content).toHaveLength(2);
  });

  it("drives the Apple TV with pyatv", async () => {
    ctx = await setup({ appleTV: "10.0.0.2", respond: (command) => (command === "power_state" ? { stdout: "PowerState.On" } : {}) });
    expect(data(await ctx.call("appletv_power", { action: "status" })).powerState).toBe("on");
    await ctx.call("appletv_remote", { key: "down", repeat: 3 });
    const opened = data(await ctx.call("appletv_open_ippytv"));
    expect(opened).toMatchObject({ opened: true, appConnected: false });
    expect(ctx.fake.commands()).toEqual(["power_state", "down", "down", "down", "turn_on", "launch_app=ippytv://open"]);
  });

  it("creates a pairing code that the app can use", async () => {
    ctx = await setup();
    const { code, expiresAt } = data(await ctx.call("ippytv_create_pairing_code"));
    expect(code).toMatch(/^\d{6}$/);
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());
    const app = await FakeApp.connect(ctx.env.url);
    expect(await app.pair(code)).toMatchObject({ type: "paired" });
  });
});

function candidate(channel: Channel, extra: Partial<ChannelCandidate> = {}): ChannelCandidate {
  return {
    ...channel,
    baseName: channel.name,
    country: "DK",
    quality: "HD",
    isBackup: false,
    isRecent: false,
    matchReason: "variant",
    score: 900,
    guideMatch: null,
    ...extra,
  };
}

const DR1_VARIANTS: ChannelCandidate[] = [
  candidate({ id: "c_aaaaaaaaaaaaaaaaaaaaaaaa", number: 10, name: "DK | DR1 FHD", group: "Nordic FHD", isFavorite: false, now: null }, { quality: "FHD" }),
  candidate({ id: "c_bbbbbbbbbbbbbbbbbbbbbbbb", number: 11, name: "DR1 (backup)", group: "Nordic", isFavorite: false, now: null }, { isBackup: true }),
  candidate({ id: "c_cccccccccccccccccccccccc", number: 12, name: "DK: DR1 SD", group: "Nordic SD", isFavorite: false, now: null }, { quality: "SD" }),
];

/** Two different channels that both fit "svt". */
const SVT_CHANNELS: ChannelCandidate[] = [
  candidate({ id: "c_dddddddddddddddddddddddd", number: 3, name: "SVT1", group: "Sweden", isFavorite: false, now: null }, { country: "SE" }),
  candidate({ id: "c_eeeeeeeeeeeeeeeeeeeeeeee", number: 4, name: "SVT2", group: "Sweden", isFavorite: false, now: null }, { country: "SE" }),
];

describe("MCP tools: finding the right channel and a working version", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    for (const response of ctx?.responses ?? []) {
      expect(response).not.toMatch(/https?:\/\//);
      expect(response).not.toContain(SECRET_USER);
    }
    await ctx?.close();
  });

  it("returns candidates instead of guessing when several different channels fit", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const candidates = SVT_CHANNELS;
    const requests: string[] = [];
    app.handler = (method) => {
      requests.push(method);
      return { ok: false, error: { code: "ambiguous", message: "Several channels match “svt”.", candidates } } as never;
    };
    const result = await ctx.call("ippytv_play_channel", { channel: "svt" });
    expect(result.isError).toBeFalsy();
    const body = data(result);
    expect(body).toMatchObject({ ambiguous: true, confirmed: false });
    expect(body.candidates.map((entry: ChannelCandidate) => entry.name)).toEqual(["SVT1", "SVT2"]);
    expect(body.message).toContain("ippytv_play_channel");
    // One short status call proves the link is alive; nothing is played.
    expect(requests).toEqual(["status", "play_channel"]);
  });

  it("passes a sanitized channel diagnosis through", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    let params: Message | null = null;
    app.handler = (method, received) => {
      params = received;
      return {
        ok: true,
        result: {
          channel: CHANNELS[0],
          isCurrent: true,
          state: "failed",
          verdict: "too_many_connections",
          summary: "The account is already using all its connections.",
          httpStatus: 509,
          host: "cdn.example",
          debug: INTERNAL_STREAM,
          account: { auth: true, status: "active", activeConnections: 1, maxConnections: 1, atCapacity: true },
        },
      };
    };
    const body = data(await ctx.call("ippytv_diagnose_channel"));
    expect(params).toEqual({});
    expect(body).toMatchObject({ verdict: "too_many_connections", httpStatus: 509, host: "cdn.example" });
    expect(body.debug).toBe("[hidden address]");
    await ctx.call("ippytv_diagnose_channel", { channel: "DR1" });
    expect(params).toEqual({ channel: "DR1" });
  });

  it("passes the full out-of-sync diagnosis with stream facts, timeline and report through unchanged but sanitized", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const findings = [
      {
        code: "video_behind_audio",
        severity: "problem",
        message: "The picture is a median 4.2 s behind the sound.",
        value: 4.2,
        unit: "s",
      },
    ];
    const stream = {
      video: { codec: "H.264", width: 1280, height: 720, resolution: "1280×720", nominalFrameRate: 50, currentFrameRate: 50 },
      audio: { codec: "AAC", channels: 2, sampleRate: 48000 },
      playlist: null,
      segment: {
        container: "mpegts",
        bytes: 1880000,
        truncated: false,
        packets: 10000,
        syncLosses: 0,
        complete: true,
        durationSeconds: 5.96,
        streams: [],
        startsWithKeyframe: false,
        firstKeyframeOffsetSeconds: 0.4,
        keyframeIntervalSeconds: 2,
        keyframes: 3,
        audioVideoOffsetSeconds: -4,
        continuityErrors: 0,
        ptsDiscontinuities: 0,
      },
      inspection: { status: "analyzed", reason: `Leaked ${INTERNAL_STREAM}`, checkedAt: null, elapsedMs: 420, requests: 3, cached: false },
    };
    const playback = { engine: "apple", sync: { medianVideoLagMs: 4200 }, activePlayers: 1, errorLog: [] };
    const timeline = [{ secondsSinceStart: 5, phase: "playing", engine: "apple", freezes: 0, stalls: 0, reconnects: 0 }];
    app.handler = () => ({
      ok: true,
      result: {
        channel: CHANNELS[0],
        isCurrent: true,
        state: "playing",
        verdict: "out_of_sync",
        summary: "Picture and sound are out of sync: the picture is 4.2 s behind the sound.",
        findings,
        stream,
        playback,
        timeline,
        recentEvents: [{ at: "2026-12-05T15:00:00Z", secondsSinceStart: 12.5, kind: "warning", title: "The picture is behind the sound", detail: null }],
        report: `IPPYTV diagnosis · DR1\nVerdict: out_of_sync – 4.2 s\nError log: ${INTERNAL_STREAM}`,
      },
    });
    const body = data(await ctx.call("ippytv_diagnose_channel"));
    expect(body.verdict).toBe("out_of_sync");
    expect(body.findings).toEqual(findings);
    expect(body.stream.video).toEqual(stream.video);
    expect(body.stream.segment).toEqual(stream.segment);
    expect(body.stream.inspection.reason).toBe("Leaked [hidden address]");
    expect(body.playback).toEqual(playback);
    expect(body.timeline).toEqual(timeline);
    expect(body.recentEvents[0].secondsSinceStart).toBe(12.5);
    expect(body.report).toContain("Verdict: out_of_sync – 4.2 s");
    expect(body.report).toContain("[hidden address]");
    const text = JSON.stringify(body);
    expect(text).not.toContain(SECRET_USER);
    expect(text).not.toContain(SECRET_PASS);
    expect(text).not.toContain("http://");
  });

  it("finds variants, probes them without playing and recommends the one that is live", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.send({ type: "event", event: "state", data: stateFor(CHANNELS[1]!, "failed") });
    await delay(30);
    const calls: Array<[string, Message]> = [];
    app.handler = (method, params) => {
      calls.push([method, params]);
      if (method === "channel_variants") {
        return { ok: true, result: { channel: candidate(CHANNELS[1]!), variants: DR1_VARIANTS } };
      }
      if (method === "probe_channels") {
        const statuses: Record<string, ProbeResult["status"]> = {
          c_aaaaaaaaaaaaaaaaaaaaaaaa: "placeholder",
          c_bbbbbbbbbbbbbbbbbbbbbbbb: "http_error",
          c_cccccccccccccccccccccccc: "live",
        };
        return {
          ok: true,
          result: {
            results: (params.channels as string[]).map((id) => ({
              channel: DR1_VARIANTS.find((entry) => entry.id === id),
              status: statuses[id],
              message: statuses[id],
              httpStatus: statuses[id] === "http_error" ? 404 : 200,
              mediaSequence: null,
              targetDuration: null,
              segmentCount: null,
              responseMs: 120,
            })),
            account: null,
            note: null,
          },
        };
      }
      return { ok: false, error: { code: "unsupported", message: "?" } };
    };
    const body = data(await ctx.call("ippytv_find_alternatives", {}));
    expect(calls[0]).toEqual(["channel_variants", { channel: CHANNELS[1]!.id, limit: 10 }]);
    expect(calls[1]).toEqual(["probe_channels", { channels: DR1_VARIANTS.map((entry) => entry.id) }]);
    expect(body.recommended).toBe("c_cccccccccccccccccccccccc");
    expect(body.alternatives.map((entry: { name: string; probe: { status: string } }) => [entry.name, entry.probe.status])).toEqual([
      ["DK: DR1 SD", "live"],
      ["DK | DR1 FHD", "placeholder"],
      ["DR1 (backup)", "http_error"],
    ]);
    expect(body.message).toContain("DK: DR1 SD");
  });

  it("does not call candidates dead when the account's only connection is in use", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = (method, params) => {
      if (method === "channel_variants") return { ok: true, result: { channel: candidate(CHANNELS[1]!), variants: DR1_VARIANTS.slice(0, 2) } };
      return {
        ok: true,
        result: {
          results: (params.channels as string[]).map((id) => ({
            channel: DR1_VARIANTS.find((entry) => entry.id === id),
            status: "connection_limit",
            message: "Not checked",
            httpStatus: null,
            mediaSequence: null,
            targetDuration: null,
            segmentCount: null,
            responseMs: null,
          })),
          account: { auth: true, status: "active", activeConnections: 1, maxConnections: 1, atCapacity: true },
          note: "The account allows only 1 connection.",
        },
      };
    };
    const body = data(await ctx.call("ippytv_find_alternatives", { channel: "DR1" }));
    expect(body.recommended).toBeNull();
    expect(body.message).toContain("1 connection");
    expect(body.message).toContain("ippytv_play_channel");
    expect(body.note).toContain("1 connection");
  });

  it("passes the reason on when candidates were held back because the connection limit is unknown", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const note =
      "The account's connection limit is unknown (M3U playlists do not report it), and a channel is playing right now. The candidates are not checked, so as not to interrupt it.";
    app.handler = (method, params) => {
      if (method === "channel_variants") return { ok: true, result: { channel: candidate(CHANNELS[1]!), variants: DR1_VARIANTS.slice(0, 2) } };
      return {
        ok: true,
        result: {
          results: (params.channels as string[]).map((id) => ({
            channel: DR1_VARIANTS.find((entry) => entry.id === id),
            status: "not_checked",
            message: "Not checked: a channel is playing and the account's connection limit is unknown.",
            httpStatus: null,
            mediaSequence: null,
            targetDuration: null,
            segmentCount: null,
            responseMs: null,
          })),
          account: null,
          note,
        },
      };
    };
    const body = data(await ctx.call("ippytv_find_alternatives", { channel: "DR1" }));
    expect(body.recommended).toBeNull();
    expect(body.note).toBe(note);
    expect(body.message).toContain("connection limit is unknown");
    expect(body.message).toContain("ippytv_play_channel");
    expect(body.message).not.toContain("only connection");
    expect(body.alternatives.map((entry: { probe: { status: string } }) => entry.probe.status)).toEqual(["not_checked", "not_checked"]);
  });

  it("refuses to probe more than five channels", async () => {
    ctx = await setup();
    const ids = Array.from({ length: 6 }, (_, index) => `c_${String(index).repeat(24)}`);
    const result = await ctx.call("ippytv_probe_channels", { channels: ids });
    expect(result.isError).toBe(true);
  });
});

describe("MCP tools: easy pairing and launch fallback", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => ctx?.close());

  it("approves the code an Apple TV shows and the app connects by itself", async () => {
    ctx = await setup();
    const app = await FakeApp.connect(ctx.env.url);
    app.send({ type: "pair_request", protocol: 1, deviceName: "Living Room", platform: "tvOS", appVersion: "1.0.2" });
    const offer = await app.next((message) => message.type === "pairing_code");
    expect(offer.code).toMatch(/^\d{6}$/);

    const status = data(await ctx.call("ippytv_status"));
    expect(status.pendingApprovals).toEqual([expect.objectContaining({ deviceName: "Living Room" })]);
    expect(JSON.stringify(status)).not.toContain(offer.code);

    const wrong = await ctx.call("ippytv_approve_device", { code: offer.code === "000000" ? "111111" : "000000" });
    expect(wrong.isError).toBe(true);

    const approved = data(await ctx.call("ippytv_approve_device", { code: offer.code }));
    expect(approved).toMatchObject({ approved: true, deviceName: "Living Room", appConnected: true });
    const paired = await app.next((message) => message.type === "paired");
    expect(paired.token).toBeTruthy();
    expect(ctx.env.link.isConnected).toBe(true);
    expect(ctx.env.pairing.authenticate(paired.token)?.name).toBe("Living Room");
  });

  it("opens IPPYTV by bundle id when the Apple TV refuses the ippytv:// link, then plays over the app link", async () => {
    ctx = await setup({
      appleTV: "10.0.0.2",
      respond: (command) => (command.startsWith("launch_app=ippytv://") ? { exitCode: 1, stderr: "Error: launch failed" } : {}),
    });
    const { code } = ctx.env.pairing.createCode();
    const first = await FakeApp.connect(ctx.env.url);
    const paired = await first.pair(code);
    first.close();
    await first.closed();
    await delay(20);

    let reconnect: Promise<void> | null = null;
    const fake = ctx.fake;
    const watcher = setInterval(() => {
      if (!reconnect && fake.commands().includes("launch_app=dk.ippytv")) {
        reconnect = (async () => {
          const app = await FakeApp.connect(ctx.env.url);
          app.handler = ippytvHandler(app);
          await app.hello(paired.token);
        })();
      }
    }, 5);
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    clearInterval(watcher);
    expect(fake.commands()).toEqual([
      "turn_on",
      "launch_app=ippytv://play?name=DR1",
      "launch_app=ippytv://play?name=DR1",
      "launch_app=dk.ippytv",
    ]);
    expect(result).toMatchObject({ confirmed: true, via: "apple_tv_and_app", channel: { name: "DR1" } });
  });

  it("does not fall back to the bundle id when pyatv is not paired", async () => {
    ctx = await setup({
      appleTV: "10.0.0.2",
      respond: (command) => (command.startsWith("launch_app=") ? { exitCode: 1, stderr: "AuthenticationError: not authenticated" } : {}),
    });
    const result = await ctx.call("appletv_open_ippytv");
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("wizard");
    expect(ctx.fake.commands()).toEqual(["turn_on", "launch_app=ippytv://open"]);
  });
});

describe("MCP tools: profiles, favourites and refresh", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    for (const response of ctx?.responses ?? []) {
      expect(response).not.toMatch(/https?:\/\//);
      expect(response).not.toContain(SECRET_USER);
      expect(response).not.toContain(SECRET_PASS);
    }
    await ctx?.close();
  });

  const PROFILES = [
    { id: "p_111111111111111111111111", name: "Living Room", method: "xtream", isActive: true },
    { id: "p_222222222222222222222222", name: "Cabin", method: "m3u", isActive: false },
  ];

  it("lists profiles and switches with the profile reference the assistant gave", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const calls: Array<[string, Message]> = [];
    app.handler = (method, params) => {
      calls.push([method, params]);
      if (method === "list_profiles") return { ok: true, result: { profiles: PROFILES, debug: INTERNAL_STREAM } };
      if (method === "switch_profile") {
        return {
          ok: true,
          result: { profile: { ...PROFILES[1], isActive: true }, changed: params.profile === "Cabin", state: stateFor(null, "idle") },
        };
      }
      return { ok: false, error: { code: "unsupported", message: "?" } };
    };
    const listed = data(await ctx.call("ippytv_list_profiles"));
    expect(listed.profiles).toEqual(PROFILES);
    expect(listed.debug).toBe("[hidden address]");

    const switched = data(await ctx.call("ippytv_switch_profile", { profile: "Cabin" }));
    expect(switched).toMatchObject({ changed: true, profile: { name: "Cabin", isActive: true } });
    expect(switched.message).toContain("Cabin");

    const again = data(await ctx.call("ippytv_switch_profile", { profile: PROFILES[1]!.id }));
    expect(again.changed).toBe(false);
    expect(again.message).toContain("already active");
    expect(calls).toEqual([
      ["list_profiles", {}],
      ["switch_profile", { profile: "Cabin" }],
      ["switch_profile", { profile: PROFILES[1]!.id }],
    ]);
  });

  it("passes the app's refusal on while profile editing is open", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = () => ({
      ok: false,
      error: { code: "sensitive_screen", message: "Profile editing is open on the Apple TV, so the profile is not switched. Close it first." },
    });
    const result = await ctx.call("ippytv_switch_profile", { profile: "Cabin" });
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("Profile editing is open");
  });

  it("sets favourites with an explicit true/false and returns candidates when the channel is ambiguous", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const calls: Array<[string, Message]> = [];
    app.handler = (method, params) => {
      calls.push([method, params]);
      if (params.channel === "svt") {
        return {
          ok: false,
          error: { code: "ambiguous", message: "Several different channels match “svt”.", candidates: SVT_CHANNELS },
        } as never;
      }
      return {
        ok: true,
        result: { channel: { ...CHANNELS[1]!, isFavorite: params.favorite }, changed: params.favorite === true, favoritesCount: 1 },
      };
    };
    const added = data(await ctx.call("ippytv_set_favorite", { channel: CHANNELS[1]!.id, favorite: true }));
    expect(added).toMatchObject({ changed: true, channel: { isFavorite: true } });
    expect(added.message).toContain("added to favourites");

    const unchanged = data(await ctx.call("ippytv_set_favorite", { channel: CHANNELS[1]!.id, favorite: false }));
    expect(unchanged.changed).toBe(false);
    expect(unchanged.message).toContain("already not a favourite");

    const ambiguous = await ctx.call("ippytv_set_favorite", { channel: "svt", favorite: true });
    expect(ambiguous.isError).toBeFalsy();
    expect(data(ambiguous)).toMatchObject({ ambiguous: true, changed: false });

    const missing = await ctx.call("ippytv_set_favorite", { channel: "DR1" });
    expect(missing.isError).toBe(true);
    expect(calls.map(([method, params]) => [method, params.favorite])).toEqual([
      ["set_favorite", true],
      ["set_favorite", false],
      ["set_favorite", true],
    ]);
  });

  it("refreshes the library and reports a failed refresh that kept the last list", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    let fail = false;
    app.handler = (method) => {
      if (method !== "refresh_library") return { ok: false, error: { code: "unsupported", message: "?" } };
      return {
        ok: true,
        result: {
          refreshed: !fail,
          message: fail
            ? "The channel list could not be refreshed. The last working list (2 channels) is still in use."
            : "The channel list and programme guide are refreshed (2 channels).",
          error: fail ? `The server did not answer: ${INTERNAL_STREAM}` : null,
          channelCount: 2,
          groupCount: 1,
          libraryUpdatedAt: "2026-12-05T18:00:00Z",
          guideAvailable: true,
          guideUpdatedAt: "2026-12-05T18:00:05Z",
          guideError: null,
        },
      };
    };
    const ok = await ctx.call("ippytv_refresh_library");
    expect(ok.isError).toBeFalsy();
    expect(data(ok)).toMatchObject({ refreshed: true, channelCount: 2, guideAvailable: true });

    fail = true;
    const failed = await ctx.call("ippytv_refresh_library");
    expect(failed.isError).toBe(true);
    const body = data(failed);
    expect(body).toMatchObject({ refreshed: false, channelCount: 2 });
    expect(body.message).toContain("last working list");
    expect(body.error).toContain("[hidden address]");
  });
});

describe("MCP tools: the \"AI is in control\" indicator", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    for (const response of ctx?.responses ?? []) {
      expect(response).not.toMatch(/https?:\/\//);
      expect(response).not.toContain(SECRET_USER);
      expect(response).not.toContain(SECRET_PASS);
    }
    await ctx?.close();
  });

  /** Records every set_activity the app receives and answers like a current IPPYTV. */
  function activityApp(app: FakeApp, fallback: NonNullable<FakeApp["handler"]> = ippytvHandler(app)) {
    const received: Message[] = [];
    app.handler = (method, params) => {
      if (method !== "set_activity") return fallback(method, params);
      received.push(params);
      return { ok: true, result: { active: params.active, expiresInSeconds: params.active ? params.seconds : null } };
    };
    return received;
  }

  async function settle(): Promise<void> {
    await delay(50);
  }

  it("shows and removes the indicator on a connected app with increasing sequence numbers", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = activityApp(app);

    const started = await ctx.call("ippytv_working_start");
    expect(started.isError).toBeFalsy();
    expect(data(started)).toMatchObject({ active: true, shown: true, expiresInSeconds: 60 });
    expect(received).toEqual([{ active: true, seconds: 60, sequence: 1 }]);

    const status = data(await ctx.call("ippytv_status"));
    expect(status.assistantActivity).toEqual({ active: true, expiresInSeconds: 60 });

    const done = await ctx.call("ippytv_working_done");
    expect(done.isError).toBeFalsy();
    expect(data(done)).toMatchObject({ active: false });
    const again = await ctx.call("ippytv_working_done");
    expect(again.isError).toBeFalsy();
    expect(received.slice(1)).toEqual([
      { active: false, seconds: 0, sequence: 2 },
      { active: false, seconds: 0, sequence: 3 },
    ]);

    const after = data(await ctx.call("ippytv_status"));
    expect(after.assistantActivity).toEqual({ active: false, expiresInSeconds: null });
    await settle();
    expect(received).toHaveLength(3);
    expect(ctx.fake.calls).toHaveLength(0);
  });

  it("uses the chosen timeout and rejects one outside 15–600 seconds", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = activityApp(app);
    expect(data(await ctx.call("ippytv_working_start", { timeout_seconds: 120 }))).toMatchObject({ expiresInSeconds: 120 });
    expect(received[0]).toMatchObject({ active: true, seconds: 120 });
    expect((await ctx.call("ippytv_working_start", { timeout_seconds: 5 })).isError).toBe(true);
    expect((await ctx.call("ippytv_working_start", { timeout_seconds: 3_600 })).isError).toBe(true);
  });

  it("never wakes the Apple TV without the app and shows the indicator once the app connects", async () => {
    ctx = await setup({ appleTV: "10.0.0.2", respond: () => ({ stdout: "PowerState.Off" }) });
    const started = await ctx.call("ippytv_working_start");
    expect(started.isError).toBeFalsy();
    expect(data(started)).toMatchObject({ active: true, shown: false, message: "It will show on the TV as soon as IPPYTV connects." });
    expect(ctx.fake.calls).toHaveLength(0);

    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app);
    const request = await app.next((message) => message.type === "request" && message.method === "set_activity");
    expect(request.params.active).toBe(true);
    expect(request.params.seconds).toBeGreaterThan(55);
    expect(request.params.seconds).toBeLessThanOrEqual(60);
    expect(ctx.fake.calls).toHaveLength(0);
  });

  it("tells the assistant to update an old app instead of failing", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const methods: string[] = [];
    const old = ippytvHandler(app);
    app.handler = (method, params) => {
      methods.push(method);
      return old(method, params);
    };
    const started = await ctx.call("ippytv_working_start");
    expect(started.isError).toBeFalsy();
    expect(data(started)).toMatchObject({ active: true, shown: false });
    expect(data(started).message).toContain("Update the app");

    // The old app is not asked again on this connection.
    await ctx.call("ippytv_refresh_library");
    expect((await ctx.call("ippytv_working_done")).isError).toBeFalsy();
    await settle();
    expect(methods.filter((method) => method === "set_activity")).toHaveLength(1);
  });

  it("keeps the indicator alive during other calls, long ones with their own budget, without reviving it", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = activityApp(app, (method) =>
      method === "refresh_library"
        ? {
            ok: true,
            result: {
              refreshed: true,
              message: "The channel list and programme guide are refreshed (2 channels).",
              error: null,
              channelCount: 2,
              groupCount: 1,
              libraryUpdatedAt: null,
              guideAvailable: false,
              guideUpdatedAt: null,
              guideError: null,
            },
          }
        : { ok: false, error: { code: "unsupported", message: "?" } },
    );
    await ctx.call("ippytv_working_start", { timeout_seconds: 15 });
    await ctx.call("ippytv_refresh_library");
    await settle();
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ active: true, sequence: 2 });
    expect(received[1]!.seconds).toBeGreaterThan(185);
    expect(received[1]!.seconds).toBeLessThanOrEqual(190);

    await ctx.call("ippytv_working_done");
    await ctx.call("ippytv_refresh_library");
    await settle();
    expect(received.map((params) => params.active)).toEqual([true, true, false]);
    expect(data(await ctx.call("ippytv_status")).assistantActivity.active).toBe(false);
  });

  it("tells the app when the indicator expired by itself, and a later call does not bring it back", async () => {
    let now = 5_000_000;
    const activity = new AssistantActivity(() => now);
    ctx = await setup({ activity });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = activityApp(app);
    await ctx.call("ippytv_working_start", { timeout_seconds: 15 });
    now += 16_000;
    const status = data(await ctx.call("ippytv_status"));
    expect(status.assistantActivity).toEqual({ active: false, expiresInSeconds: null });
    await settle();
    expect(received.map((params) => params.active)).toEqual([true, false]);
  });
});

describe("MCP tools: what the TV really shows", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    for (const response of ctx?.responses ?? []) {
      expect(response).not.toMatch(/https?:\/\//);
      expect(response).not.toContain(SECRET_USER);
    }
    await ctx?.close();
  });

  const PRESSED_KEYS = ["up", "down", "left", "right", "select", "menu", "home", "play_pause", "play", "pause"];

  /**
   * An app that is connected while the Apple TV shows something over it, such
   * as the screen saver. `launch_app` brings it to the front when
   * `launchBringsToFront` says so.
   */
  async function coveredApp(options: { power?: "On" | "Off"; launchBringsToFront?: (command: string) => boolean } = {}) {
    let foreground: AppForeground | null = "inactive";
    let app: FakeApp | null = null;
    ctx = await setup({
      appleTV: "10.0.0.2",
      respond: (command) => {
        if (command === "power_state") return { stdout: `PowerState.${options.power ?? "On"}` };
        if (command.startsWith("launch_app=") && (options.launchBringsToFront ?? (() => true))(command)) {
          // Like didBecomeActive: the app sends its current state at once.
          setTimeout(() => {
            foreground = "active";
            const reply = app?.handler?.("status", {});
            if (reply?.ok) app?.send({ type: "event", event: "state", data: reply.result });
          }, 20);
        }
      },
    });
    const paired = await pairedApp(ctx.env.url, ctx.env.pairing);
    app = paired.app;
    app.handler = ippytvHandler(app, "playing", () => foreground);
    app.send({ type: "event", event: "state", data: stateFor(null, "idle", "inactive") });
    await delay(20);
    return { app, foreground: () => foreground };
  }

  it("reports covered, not playing, while the screen saver lies over a playing channel", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    let foreground: AppForeground | null = "active";
    app.handler = (method) =>
      method === "status" ? { ok: true, result: stateFor(CHANNELS[0]!, "playing", foreground) } : null;

    const expectations: Array<[AppForeground | null, string, boolean | null]> = [
      ["active", "channel", true],
      ["inactive", "covered", false],
      ["background", "not_in_front", false],
      [null, "unknown", null],
    ];
    for (const [value, showing, onScreen] of expectations) {
      foreground = value;
      const status = data(await ctx.call("ippytv_status"));
      expect(status.tv).toMatchObject({ showing, onScreen });
      expect(status.bridge.appConnected).toBe(true);
      if (onScreen !== true) expect(status.tv.message).not.toContain("is on the TV with picture");
    }
    foreground = "inactive";
    expect(data(await ctx.call("ippytv_status")).tv.message).toContain("screen saver");
    expect(ctx.fake.calls).toHaveLength(0);
  });

  it("tells a sleeping Apple TV from one that shows something else when the app is away", async () => {
    let power = "PowerState.Off";
    ctx = await setup({ appleTV: "10.0.0.2", respond: () => ({ stdout: power }) });
    expect(data(await ctx.call("ippytv_status")).tv).toMatchObject({ showing: "apple_tv_off", onScreen: false });
    power = "PowerState.On";
    const awake = data(await ctx.call("ippytv_status")).tv;
    expect(awake).toMatchObject({ showing: "not_in_front", onScreen: false });
    expect(awake.message).toContain("home screen");
    expect(ctx.fake.commands()).toEqual(["power_state", "power_state"]);
  });

  it("drops a link that no longer answers and reports from the Apple TV instead of stale state", async () => {
    ctx = await setup({ appleTV: "10.0.0.2", respond: () => ({ stdout: "PowerState.On" }) });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.send({ type: "event", event: "state", data: stateFor(CHANNELS[0]!, "playing") });
    await delay(20);
    app.handler = () => null; // suspended by tvOS: the socket is open but nobody answers
    const status = data(await ctx.call("ippytv_status"));
    expect(status.bridge.appConnected).toBe(false);
    expect(status.app).toBeNull();
    expect(status.tv).toMatchObject({ showing: "not_in_front", onScreen: false });
    expect(ctx.fake.commands()).toEqual(["power_state"]);
  });

  it("brings a covered app to the front with launch_app, without keys or turn_on, and confirms only then", async () => {
    await coveredApp();
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(ctx.fake.commands()).toEqual(["power_state", "launch_app=ippytv://open"]);
    expect(result).toMatchObject({
      confirmed: true,
      onScreen: true,
      via: "apple_tv_and_app",
      tv: { showing: "channel", onScreen: true },
      front: { inFront: true, launchedWith: "deep_link", woke: false },
      message: "Now playing DR1 on the TV. Tell the people watching what is on and why with ippytv_show_message.",
    });
  });

  it("wakes a sleeping Apple TV before bringing the app forward", async () => {
    await coveredApp({ power: "Off" });
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(ctx.fake.commands()).toEqual(["power_state", "turn_on", "launch_app=ippytv://open"]);
    expect(result).toMatchObject({ confirmed: true, front: { woke: true } });
  });

  it("tries the bundle id once more and says precisely what is in the way when the app stays covered", async () => {
    await coveredApp({ launchBringsToFront: () => false });
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    const commands = ctx.fake.commands();
    expect(commands).toEqual(["power_state", "launch_app=ippytv://open", "launch_app=dk.ippytv"]);
    expect(commands.some((command) => PRESSED_KEYS.includes(command ?? ""))).toBe(false);
    expect(result).toMatchObject({ confirmed: false, onScreen: false, tv: { showing: "covered", onScreen: false } });
    expect(result.message).toContain("is not on the TV");
    expect(result.message).toContain("screen saver");
    expect(result.message).toContain("pick their user");
    expect(result.message).not.toContain("appletv_open_ippytv");
    expect(result.message).toContain("ask the user instead of trying again");
    expect(result.message).not.toContain("Now playing");
  });

  it("still reports the started channel when pyatv fails while bringing the app forward", async () => {
    ctx = await setup({
      appleTV: "10.0.0.2",
      respond: (command) =>
        command === "power_state" ? { stdout: "PowerState.On" } : { exitCode: 1, stderr: "Authentication error: not paired" },
    });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app, "playing", () => "inactive");
    const result = await ctx.call("ippytv_play_channel", { channel: "DR1" });
    expect(result.isError).toBeFalsy();
    const body = data(result);
    expect(body).toMatchObject({ confirmed: false, tv: { showing: "covered" }, channel: { name: "DR1" } });
    expect(body.frontError).toContain("could not bring IPPYTV forward");
    expect(body.frontError).toContain("wizard");
    expect(body.message).toContain("started in IPPYTV");
    expect(body.message).not.toContain("appletv_open_ippytv");
    expect(body.message).toContain("ask the user instead of trying again");
  });

  it("starts the channel but says it cannot bring a covered app forward without an Apple TV", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app, "playing", () => "inactive");
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(result).toMatchObject({ confirmed: false, tv: { showing: "covered" } });
    expect(result.message).toContain("IPPYTV_APPLETV");
  });

  it("does not call a playing channel confirmed while the player is not full screen", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = (method, params) => {
      if (method === "status") return { ok: true, result: stateFor(null, "idle") };
      if (method !== "play_channel") return null;
      const preview = { ...stateFor(CHANNELS[0]!, "playing"), screen: "library" as const };
      setTimeout(() => app.send({ type: "event", event: "state", data: preview }), 10);
      return { ok: true, result: { channel: CHANNELS[0], state: stateFor(CHANNELS[0]!, "connecting") } };
    };
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(result.confirmed).toBe(false);
  });

  it("confirms an older app without the field as before, but says it cannot see the TV", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app, "playing", () => null);
    const result = data(await ctx.call("ippytv_play_channel", { channel: "DR1" }));
    expect(result).toMatchObject({ confirmed: true, onScreen: null, tv: { showing: "unknown" } });
    expect(result.message).toContain("update IPPYTV");
    expect(ctx.fake.calls).toHaveLength(0);
  });

  it("replaces a dead link through the closed-app path: turn_on, deep link and a fresh connection", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { app: zombie, token } = await pairedApp(ctx.env.url, ctx.env.pairing);
    zombie.handler = () => null;
    let reconnect: Promise<void> | null = null;
    const watcher = setInterval(() => {
      if (!reconnect && ctx.fake.commands().some((command) => command?.startsWith("launch_app="))) {
        reconnect = (async () => {
          const app = await FakeApp.connect(ctx.env.url);
          app.handler = ippytvHandler(app);
          await app.hello(token);
        })();
      }
    }, 5);
    const result = data(await ctx.call("ippytv_play_channel", { channel: CHANNELS[0]!.id }));
    clearInterval(watcher);
    expect(ctx.fake.commands()).toEqual(["turn_on", `launch_app=ippytv://play?channel=${CHANNELS[0]!.id}`]);
    expect(result).toMatchObject({ confirmed: true, via: "apple_tv_and_app", tv: { showing: "channel" } });
  });

  it("marks a screenshot of a covered app as IPPYTV's own window, not the TV", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    app.handler = ippytvHandler(app, "playing", () => "inactive");
    const result = await ctx.call("ippytv_screenshot", {});
    expect(result.content[0]).toMatchObject({ type: "image" });
    const metadata = JSON.parse((result.content[1] as { text: string }).text);
    expect(metadata).toMatchObject({ foreground: "inactive", tv: { onScreen: false, showing: "covered" } });
    const note = (result.content[2] as { text: string }).text;
    expect(note).toMatch(/^NOTE: /);
    expect(note).toContain("IPPYTV's own window");
  });

  it("opens a running but covered app without waking a TV that is on, and reports inFront", async () => {
    await coveredApp();
    const opened = data(await ctx.call("appletv_open_ippytv"));
    expect(ctx.fake.commands()).toEqual(["power_state", "launch_app=ippytv://open"]);
    expect(opened).toMatchObject({ opened: true, appConnected: true, inFront: true, tv: { onScreen: true } });
  });

  it("reports inFront=false from appletv_open_ippytv when the app stays covered", async () => {
    await coveredApp({ launchBringsToFront: () => false });
    const opened = data(await ctx.call("appletv_open_ippytv"));
    expect(opened).toMatchObject({ inFront: false, tv: { showing: "covered", onScreen: false } });
    expect(opened.message).toContain("not in front");
  });
});

describe("MCP tools: opening an app that is already in front", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => ctx?.close());

  for (const [label, foreground, inFront] of [
    ["in front", "active", true],
    ["from before the visibility check", null, null],
  ] as const) {
    it(`launches once and answers at once for an app ${label}`, async () => {
      ctx = await setup({ appleTV: "10.0.0.2", respond: (command) => (command === "power_state" ? { stdout: "PowerState.On" } : {}) });
      const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
      app.handler = ippytvHandler(app, "playing", () => foreground);
      const started = Date.now();
      const opened = data(await ctx.call("appletv_open_ippytv"));
      expect(Date.now() - started).toBeLessThan(250);
      expect(ctx.fake.commands()).toEqual(["power_state", "launch_app=ippytv://open"]);
      expect(opened).toMatchObject({ appConnected: true, inFront });
    });
  }
});

describe("MCP tools: a short assistant message on the TV", () => {
  let ctx: Awaited<ReturnType<typeof setup>>;
  afterEach(async () => {
    for (const response of ctx?.responses ?? []) {
      expect(response).not.toMatch(/https?:\/\//);
      expect(response).not.toContain(SECRET_USER);
      expect(response).not.toContain(SECRET_PASS);
    }
    await ctx?.close();
  });

  /** Records every show_message the app receives and answers like a current IPPYTV. */
  function messageApp(app: FakeApp, answer: (params: Message) => unknown = () => ({ shown: true, visibleSeconds: 9 })) {
    const received: Message[] = [];
    const fallback = ippytvHandler(app);
    app.handler = (method, params) => {
      if (method !== "show_message") return fallback(method, params);
      received.push(params);
      return { ok: true, result: answer(params) };
    };
    return received;
  }

  it("sends the trimmed text with increasing sequence numbers and says how long it stays", async () => {
    ctx = await setup({ appleTV: "10.0.0.2" });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);

    const first = await ctx.call("ippytv_show_message", { text: "  DR2: Deadline, live now. The UHD version did not respond.  " });
    expect(first.isError).toBeFalsy();
    expect(data(first)).toEqual({
      shown: true,
      visibleSeconds: 9,
      message: "Shown on the TV. It disappears by itself after about 9 seconds.",
    });
    await ctx.call("ippytv_show_message", { text: "SVT1 is on." });
    expect(received).toEqual([
      { text: "DR2: Deadline, live now. The UHD version did not respond.", sequence: 1 },
      { text: "SVT1 is on.", sequence: 2 },
    ]);
    // Text on the screen never wakes or controls the Apple TV.
    expect(ctx.fake.calls).toHaveLength(0);
  });

  it("never lets an address reach the TV", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);
    await ctx.call("ippytv_show_message", { text: `DR1 is on from ${INTERNAL_STREAM} now.` });
    expect(received[0]!.text).toBe("DR1 is on from [hidden address] now.");
    expect(received[0]!.text).not.toContain(SECRET_PASS);
  });

  it("hides addresses without a scheme, with any scheme, and split by invisible characters", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);
    const texts = [
      "DR1 is on, also at www.dr.dk/live.",
      "SVT1 is on from rtsps://example.invalid/live/demo now.",
      "NRK1 is on from https:\u200B//example.invalid/x now.",
      "DR2 is on from https:\u200D//example.invalid/x now.",
      "ZDF is on from srtp://example.invalid/zdf or xhttps://example.invalid/y.",
      "The playlist is file:///Users/demo/TV/channels.m3u",
      "Arte is on from foo://example.invalid/x now.",
    ];
    for (const text of texts) await ctx.call("ippytv_show_message", { text });
    expect(received.map((message) => message.text)).toEqual([
      "DR1 is on, also at [hidden address].",
      "SVT1 is on from [hidden address] now.",
      "NRK1 is on from [hidden address] now.",
      "DR2 is on from [hidden address] now.",
      "ZDF is on from [hidden address] or [hidden address]",
      "The playlist is [hidden address]",
      "Arte is on from [hidden address] now.",
    ]);
    for (const message of received) {
      expect(message.text).not.toMatch(/example\.invalid|dr\.dk|Users|:\/\//);
    }
  });

  it("turns line breaks and tabs into spaces so words stay apart", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);
    await ctx.call("ippytv_show_message", { text: "DR1\nviser nyheder." });
    await ctx.call("ippytv_show_message", { text: "DR1\tviser" });
    await ctx.call("ippytv_show_message", { text: "DR1 \u200B\r\n viser" });
    expect(received.map((message) => message.text)).toEqual(["DR1 viser nyheder.", "DR1 viser", "DR1 viser"]);
  });

  it("drops invisible characters but keeps emoji joined, and refuses a text with nothing readable", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);
    await ctx.call("ippytv_show_message", { text: "DR1\u202E is on 👨\u200D👩\u200D👧" });
    expect(received[0]!.text).toBe("DR1 is on 👨\u200D👩\u200D👧");

    const empty = await ctx.call("ippytv_show_message", { text: "\u200B\u2060" });
    expect(empty.isError).toBe(true);
    expect(received).toHaveLength(1);
  });

  it("rejects an empty text and one longer than 140 characters before it reaches the app", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);
    expect((await ctx.call("ippytv_show_message", { text: "   " })).isError).toBe(true);
    expect((await ctx.call("ippytv_show_message", { text: "a".repeat(141) })).isError).toBe(true);
    expect((await ctx.call("ippytv_show_message", { text: "a".repeat(140) })).isError).toBeFalsy();
    expect(received).toHaveLength(1);
  });

  it("says nothing was shown without the app, never wakes the TV, and does not show it later", async () => {
    ctx = await setup({ appleTV: "10.0.0.2", respond: () => ({ stdout: "PowerState.Off" }) });
    const result = await ctx.call("ippytv_show_message", { text: "NRK1 is on." });
    expect(result.isError).toBeFalsy();
    expect(data(result)).toEqual({
      shown: false,
      visibleSeconds: 0,
      message: "IPPYTV is not connected, so nothing was shown. Messages are not saved for later.",
    });
    expect(ctx.fake.calls).toHaveLength(0);

    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const received = messageApp(app);
    await delay(100);
    expect(received).toHaveLength(0);
    expect(app.messages.some((message) => message.method === "show_message")).toBe(false);
  });

  it("tells the assistant to update an old app and does not ask it again on the same connection", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const methods: string[] = [];
    const old = ippytvHandler(app);
    app.handler = (method, params) => {
      methods.push(method);
      return old(method, params);
    };
    const first = await ctx.call("ippytv_show_message", { text: "DR1 is on." });
    expect(first.isError).toBeFalsy();
    expect(data(first)).toMatchObject({ shown: false, message: "The connected IPPYTV app is too old to show messages. Update the app." });
    expect(data(await ctx.call("ippytv_show_message", { text: "DR2 is on." })).shown).toBe(false);
    expect(methods.filter((method) => method === "show_message")).toHaveLength(1);
  });

  it("is honest when the app does not answer in time", async () => {
    ctx = await setup({ link: { activityRequestTimeoutMs: 100 } });
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    const fallback = ippytvHandler(app);
    app.handler = (method, params) => (method === "show_message" ? null : fallback(method, params));
    const result = await ctx.call("ippytv_show_message", { text: "DR1 is on." });
    expect(result.isError).toBeFalsy();
    expect(data(result)).toEqual({
      shown: false,
      visibleSeconds: 0,
      message: "IPPYTV did not answer in time. The message was probably not shown.",
    });
  });

  it("says so when the app ignored it for a newer message", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    messageApp(app, () => ({ shown: false, visibleSeconds: 0 }));
    const result = data(await ctx.call("ippytv_show_message", { text: "DR1 is on." }));
    expect(result).toMatchObject({ shown: false, visibleSeconds: 0 });
    expect(result.message).toContain("newer message");
  });

  it("does not claim anyone sees it while IPPYTV is not in front", async () => {
    ctx = await setup();
    const { app } = await pairedApp(ctx.env.url, ctx.env.pairing);
    messageApp(app);
    app.send({ type: "event", event: "state", data: stateFor(CHANNELS[0]!, "playing", "inactive") });
    await delay(50);
    const result = data(await ctx.call("ippytv_show_message", { text: "DR1 is on." }));
    expect(result).toEqual({
      shown: false,
      visibleSeconds: 0,
      message: "The app received it, but IPPYTV is not in front, so nobody sees it.",
    });
  });
});
