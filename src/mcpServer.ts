import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import {
  AppLink,
  AppNotConnectedError,
  AppRequestError,
  BRIDGE_VERSION,
  type ActivityPushOutcome,
  type MessagePushResult,
} from "./appLink.js";
import {
  AppleTVController,
  AppleTVError,
  OPEN_DEEP_LINK,
  REMOTE_KEYS,
  buildPlayDeepLink,
  type PowerState,
  type RemoteKey,
} from "./appleTV.js";
import {
  ACTIVITY_DEFAULT_IDLE_MS,
  ACTIVITY_MAX_IDLE_MS,
  ACTIVITY_MIN_IDLE_MS,
  ACTIVITY_TOOL_BUDGET_MS,
  type AssistantActivity,
} from "./assistantActivity.js";
import type { PairingService } from "./pairing.js";
import type {
  AppState,
  Channel,
  ChannelCandidate,
  ChannelVariantsResult,
  PlaybackAction,
  ProbeChannelsResult,
  ProbeResult,
  ProbeStatus,
  ProfilesResult,
  RefreshLibraryResult,
  ScreenshotResult,
  SetFavoriteResult,
  SwitchProfileResult,
} from "./protocol.js";
import { sanitizeDisplayText, sanitizeText, sanitizeValue } from "./sanitize.js";
import { describeTvPresence, type TvPresence } from "./tvPresence.js";

export interface ToolTimeouts {
  /** How long play_channel waits for a confirmed `playing`. */
  playConfirmMs: number;
  /** How long to wait for the app to connect after a launch via pyatv. */
  appConnectMs: number;
  /** Pause before launch_app is retried, in case the Apple TV is still waking up. */
  launchRetryDelayMs: number;
  /** How long ippytv_approve_device waits for the approved Apple TV to connect. */
  approveConnectMs: number;
  /** How long to wait for the app to report itself in front after each launch_app. */
  frontMs: number;
  /** A short status call that exposes a dead connection before the bridge trusts it. */
  aliveMs: number;
}

export const DEFAULT_TOOL_TIMEOUTS: ToolTimeouts = {
  playConfirmMs: 15_000,
  appConnectMs: 25_000,
  launchRetryDelayMs: 2_000,
  approveConnectMs: 5_000,
  frontMs: 10_000,
  aliveMs: 5_000,
};

/** At most this many channels are probed per call (sequential manifest GETs in the app). */
export const MAX_PROBE_CHANNELS = 5;

/** Hosted mode (IPPYTV Connect): the household's subscription, looked up on every call. */
export interface HostedSubscription {
  /** ISO time the subscription period ends. */
  activeUntil(): string;
  isActive(): boolean;
}

export interface BridgeServices {
  appLink: AppLink;
  /** In hosted mode an unconfigured controller: the hosted bridge can never reach the Apple TV. */
  appleTV: AppleTVController;
  /** Absent in hosted mode, where there is no pairing. */
  pairing?: PairingService | null;
  /** Set for hosted mode: no pairing, pyatv or live-in-browser tools and texts. */
  hosted?: HostedSubscription;
  timeouts?: Partial<ToolTimeouts>;
}

export const HOSTED_NOT_CONNECTED_HINT =
  'IPPYTV is not connected right now. This hosted connection (IPPYTV Connect) only works while IPPYTV is open on the Apple TV with IPPYTV Connect turned on under Profiles → Remote control ("Fjernstyring"). It cannot turn on the Apple TV or open IPPYTV: ask the user to turn on the TV and open IPPYTV, then try again.';

export const HOSTED_SUBSCRIPTION_ENDED =
  "The IPPYTV Connect subscription for this household has ended. Renew it in IPPYTV, or use the free self-hosted bridge.";

const HOSTED_CANNOT_BRING_FORWARD =
  "This hosted connection cannot bring IPPYTV forward. Ask the user to close what lies on top (for example press back on the remote, or pick their user in tvOS).";

const NOT_CONNECTED_HINT =
  'IPPYTV is not connected to the bridge. Check that IPPYTV is open on the Apple TV, that Remote control ("Fjernstyring") is enabled in Profiles → Manage profiles, and that the Apple TV can reach the bridge on the same network. If an Apple TV is configured, appletv_open_ippytv can open the app; then try again.';

function json(value: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(sanitizeValue(value), null, 2) }] };
}

function failure(message: string): CallToolResult {
  return { content: [{ type: "text", text: sanitizeText(message) }], isError: true };
}

function describeError(error: unknown, notConnectedHint = NOT_CONNECTED_HINT): string {
  if (error instanceof AppNotConnectedError) {
    return error.message === new AppNotConnectedError().message ? notConnectedHint : `${error.message} ${notConnectedHint}`;
  }
  if (error instanceof AppRequestError || error instanceof AppleTVError) return error.message;
  return `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
}

/** Runs a handler and turns every error into a readable tool result. */
async function guardedWith(notConnectedHint: string, handler: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await handler();
  } catch (error) {
    return failure(describeError(error, notConnectedHint));
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function playbackSummary(state: AppState | null): string {
  if (!state) return "unknown";
  const playback = state.playback;
  const channel = playback.channel ? `${playback.channel.name}` : "no channel";
  return `${playback.state} (${channel})`;
}

/** Order of channel probes: what provably works comes first. */
const PROBE_RANK: Record<ProbeStatus, number> = {
  live: 0,
  responding: 1,
  not_checkable: 2,
  not_hls: 2,
  connection_limit: 3,
  not_checked: 3,
  placeholder: 5,
  timeout: 6,
  http_error: 6,
  unreachable: 6,
  error: 7,
};

function isPlayable(status: ProbeStatus | undefined): boolean {
  return status === "live" || status === "responding";
}

function ambiguousResult(error: AppRequestError, extra: Record<string, unknown> = {}): CallToolResult {
  return json({
    ...extra,
    confirmed: false,
    ambiguous: true,
    message: `${error.message} Pick one of the candidates and call ippytv_play_channel with its id, or ask the user.`,
    candidates: error.candidates,
  });
}

interface ToolContext {
  server: McpServer;
  appLink: AppLink;
  appleTV: AppleTVController;
  pairing: PairingService | null;
  hosted: HostedSubscription | null;
  /** What to tell the assistant when the app is not connected. */
  notConnectedHint: string;
  /** Runs a handler and turns every error into a readable tool result. */
  guarded: (handler: () => Promise<CallToolResult>) => Promise<CallToolResult>;
  timeouts: ToolTimeouts;
}

const readOnly = { readOnlyHint: true, openWorldHint: false } as const;

/** Sent to the MCP client on connect, so the assistant knows how the TV shows that it is working. */
export const SERVER_INSTRUCTIONS =
  "IPPYTV runs on a shared TV that other people may be watching. As soon as a request involves the TV or IPPYTV, call ippytv_working_start before anything else, so the TV shows that an AI is in control. Call ippytv_working_done when you are finished, also after an error. Other tool calls keep the indicator alive; it disappears by itself if you forget. After you have put something on the TV, tell the people watching what it is and why with ippytv_show_message: one short sentence in their language.";

/** Hosted mode: the same, plus what a hosted connection can and cannot do. */
export const HOSTED_SERVER_INSTRUCTIONS = `${SERVER_INSTRUCTIONS} This is a hosted IPPYTV Connect connection: it controls IPPYTV only while the app is open on the Apple TV. It cannot turn on the Apple TV, open IPPYTV or press remote keys; when IPPYTV is not connected, ask the user to open IPPYTV on the Apple TV.`;

/** Hosted mode: once the household's subscription has ended, every tool says so instead of acting. */
function requireActiveSubscription(server: McpServer, hosted: HostedSubscription): void {
  type Callback = (...args: unknown[]) => unknown;
  const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, callback: Callback) => unknown;
  const gated = (name: string, config: unknown, callback: Callback) =>
    register(name, config, async (...args: unknown[]) => (hosted.isActive() ? callback(...args) : failure(HOSTED_SUBSCRIPTION_ENDED)));
  (server as unknown as { registerTool: typeof gated }).registerTool = gated;
}

const ACTIVITY_TOOLS = new Set(["ippytv_working_start", "ippytv_working_done"]);

/**
 * Lets every tool keep the "AI is in control" indicator alive: before the call
 * with the call's worst case, after the call with the normal idle limit.
 * Extending never revives an expired indicator.
 */
function keepActivityAlive(server: McpServer, activity: AssistantActivity): void {
  type Callback = (...args: unknown[]) => unknown;
  const register = server.registerTool.bind(server) as unknown as (name: string, config: unknown, callback: Callback) => unknown;
  const tracked = (name: string, config: unknown, callback: Callback) => {
    if (ACTIVITY_TOOLS.has(name)) return register(name, config, callback);
    const budget = ACTIVITY_TOOL_BUDGET_MS[name];
    return register(name, config, async (...args: unknown[]) => {
      activity.touch(budget);
      try {
        return await callback(...args);
      } finally {
        activity.touch();
      }
    });
  };
  (server as unknown as { registerTool: typeof tracked }).registerTool = tracked;
}

export function createMcpServer(services: BridgeServices): McpServer {
  const hosted = services.hosted ?? null;
  const server = new McpServer(
    { name: "ippytv-bridge", version: BRIDGE_VERSION },
    { instructions: hosted ? HOSTED_SERVER_INSTRUCTIONS : SERVER_INSTRUCTIONS },
  );
  // Installed first, so at call time the subscription check runs before anything else
  // and an ended subscription never touches the TV's indicator.
  if (hosted) requireActiveSubscription(server, hosted);
  keepActivityAlive(server, services.appLink.activity);
  const notConnectedHint = hosted ? HOSTED_NOT_CONNECTED_HINT : NOT_CONNECTED_HINT;
  const context: ToolContext = {
    server,
    appLink: services.appLink,
    appleTV: services.appleTV,
    pairing: hosted ? null : (services.pairing ?? null),
    hosted,
    notConnectedHint,
    guarded: (handler) => guardedWith(notConnectedHint, handler),
    timeouts: { ...DEFAULT_TOOL_TIMEOUTS, ...services.timeouts },
  };
  registerActivityTools(context);
  registerCatalogTools(context);
  registerPlaybackTools(context);
  registerDiagnosticTools(context);
  registerLibraryTools(context);
  registerScreenAndPairingTools(context);
  if (!hosted) registerAppleTVTools(context);
  return server;
}

function activityStatus(activity: AssistantActivity): { active: boolean; expiresInSeconds: number | null } {
  const snapshot = activity.snapshot();
  return { active: snapshot.active, expiresInSeconds: snapshot.active ? Math.ceil(snapshot.remainingMs / 1000) : null };
}

const ACTIVITY_START_MESSAGES: Record<ActivityPushOutcome, string> = {
  shown: "The TV now shows that an AI is controlling IPPYTV. Call ippytv_working_done when you are finished.",
  not_connected: "It will show on the TV as soon as IPPYTV connects.",
  unsupported: "IPPYTV on the Apple TV is too old to show it. Update the app.",
  failed: "IPPYTV did not confirm it in time, so the TV may not show it.",
};

const ACTIVITY_DONE_MESSAGES: Record<ActivityPushOutcome, string> = {
  shown: "Done. The TV no longer shows that an AI is controlling IPPYTV.",
  not_connected: "Done. Nothing is shown on the TV.",
  unsupported: "Done. Nothing is shown on the TV.",
  failed: "Done. IPPYTV did not confirm it in time; the indicator disappears by itself when its time limit runs out.",
};

/** The longest assistant message the tool accepts: at most three lines on the TV. */
export const MESSAGE_MAX_CHARACTERS = 140;

export const SHOW_MESSAGE_DESCRIPTION = `Write a short message on the TV, on top of whatever is showing, so the people watching see what you put on and why. The TV writes it out word by word and hides it by itself after a few seconds. After you have put something on (a confirmed ippytv_play_channel, or a different version than asked for), send ONE short message: one sentence, about 60–110 characters, at most ${MESSAGE_MAX_CHARACTERS}, in the user's language. Say what is on (programme or channel, language or quality when it matters) and why this one, especially when it differs from what was asked or there were several options. No ids, URLs, markdown or emoji. Do not send one for status or read-only calls. A new message replaces the one on screen. Example: "DR2: Deadline, live now. The UHD version did not respond, so this is the best one in 1080p." Never wakes the Apple TV or opens the app; nothing is saved for later when IPPYTV is not connected.`;

/** What the assistant may tell the user. `shown` is true only when someone can see it on the TV. */
function messageAnswer(result: MessagePushResult, inFront: boolean | null): { shown: boolean; message: string } {
  switch (result.outcome) {
    case "shown":
      if (inFront === false) {
        return { shown: false, message: "The app received it, but IPPYTV is not in front, so nobody sees it." };
      }
      return {
        shown: true,
        message: `Shown on the TV. It disappears by itself after about ${result.visibleSeconds} seconds.`,
      };
    case "superseded":
      return { shown: false, message: "IPPYTV did not show it, because a newer message is already on the TV." };
    case "not_connected":
      return { shown: false, message: "IPPYTV is not connected, so nothing was shown. Messages are not saved for later." };
    case "unsupported":
      return { shown: false, message: "The connected IPPYTV app is too old to show messages. Update the app." };
    case "failed":
      return { shown: false, message: "IPPYTV did not answer in time. The message was probably not shown." };
  }
}

/** "AI is in control": never wakes the Apple TV and never opens the app. */
function registerActivityTools({ server, appLink, guarded }: ToolContext): void {
  server.registerTool(
    "ippytv_working_start",
    {
      title: "Show that an AI is in control",
      description: `Show on the TV that an AI assistant is controlling IPPYTV right now, so people in the room know why channels and screens change. Call this FIRST, as soon as a request involves the TV or IPPYTV, before any other tool, and call ippytv_working_done when you are finished (also after an error). Other tool calls keep it alive. It disappears by itself after timeout_seconds without tool calls, after at most 10 minutes, or if the app loses the bridge. Never wakes the Apple TV or opens the app. shown=false is not an error: it is shown once IPPYTV connects, or the app needs an update.`,
      inputSchema: {
        timeout_seconds: z
          .number()
          .int()
          .min(ACTIVITY_MIN_IDLE_MS / 1000)
          .max(ACTIVITY_MAX_IDLE_MS / 1000)
          .default(ACTIVITY_DEFAULT_IDLE_MS / 1000)
          .describe("Seconds without tool calls before it disappears by itself (default 60)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ timeout_seconds }) =>
      guarded(async () => {
        const outcome = await appLink.startAssistantActivity(timeout_seconds * 1000);
        const status = activityStatus(appLink.activity);
        return json({
          active: status.active,
          shown: outcome === "shown",
          expiresInSeconds: status.expiresInSeconds,
          message: ACTIVITY_START_MESSAGES[outcome],
        });
      }),
  );

  server.registerTool(
    "ippytv_working_done",
    {
      title: "Done controlling the TV",
      description:
        "Remove the \"AI is in control\" indicator from the TV. Call this LAST, when you are finished with a request that used ippytv_working_start, also after an error. Safe to call more than once.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () =>
      guarded(async () => {
        const outcome = await appLink.endAssistantActivity();
        return json({
          active: false,
          message: ACTIVITY_DONE_MESSAGES[outcome],
        });
      }),
  );

  server.registerTool(
    "ippytv_show_message",
    {
      title: "Write a message on the TV",
      description: SHOW_MESSAGE_DESCRIPTION,
      inputSchema: {
        text: z
          .string()
          .trim()
          .min(1)
          .max(MESSAGE_MAX_CHARACTERS)
          .describe(`One sentence, at most ${MESSAGE_MAX_CHARACTERS} characters: what is on, and why this one`),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    ({ text }) =>
      guarded(async () => {
        const visible = sanitizeDisplayText(text).trim();
        if (!visible) return failure("The text has nothing readable to show. Send one plain sentence.");
        // A message is only text on the screen: it never wakes the Apple TV or opens the app.
        const result = await appLink.showAssistantMessage(visible);
        const foreground = appLink.state?.foreground;
        const inFront = foreground === undefined ? null : foreground === "active";
        const answer = messageAnswer(result, inFront);
        return json({ shown: answer.shown, visibleSeconds: answer.shown ? result.visibleSeconds : 0, message: answer.message });
      }),
  );
}

/** Status and channel catalog: needs the app connection and never turns on the TV. */
function registerCatalogTools(context: ToolContext): void {
  const { server, appLink, appleTV, pairing, hosted, guarded, notConnectedHint, timeouts } = context;
  server.registerTool(
    "ippytv_status",
    {
      title: "IPPYTV status",
      description:
        `Show what the TV shows right now and what IPPYTV is doing. \`tv\` is the truth about the TV: onScreen=true only when IPPYTV is in front; showing is channel (the channel is on the TV with picture), ippytv (IPPYTV in front on another screen), covered (the screen saver, tvOS' user picker or Control Center lies over IPPYTV), not_in_front (home screen, another app, or remote control off), apple_tv_off (asleep) or unknown. Never tell the user something plays on the TV unless tv.showing is channel. Also: connection, screen, profile, what IPPYTV plays (channel, Now/Next, playing/paused/failed) and ${
        hosted ? "until when the IPPYTV Connect subscription runs" : "Apple TVs waiting for approval"
      }. Call this first.`,
      annotations: readOnly,
    },
    () =>
      guarded(async () => {
        // Fresh state from the app; a connection that does not answer is dropped as dead.
        if (appLink.isConnected) await appLink.checkAlive(timeouts.aliveMs);
        const connection = appLink.isConnected ? appLink.connection : null;
        let appleTVPower: PowerState | null = null;
        let appleTVError: string | null = null;
        if (!connection && appleTV.isConfigured) {
          try {
            appleTVPower = await appleTV.powerState();
          } catch (error) {
            appleTVError = describeError(error);
          }
        }
        const pendingApprovals = pairing?.pendingApprovals() ?? [];
        const presence = describeTvPresence({
          appConnected: connection !== null,
          state: appLink.state,
          appleTVConfigured: appleTV.isConfigured,
          powerState: appleTVPower,
        });
        const tv =
          hosted && !connection
            ? { ...presence, message: "IPPYTV is not connected, so it cannot be seen what the TV shows." }
            : presence;
        const device = connection ? { id: connection.deviceId, name: connection.deviceName } : null;
        return json({
          tv,
          bridge: hosted
            ? {
                version: BRIDGE_VERSION,
                mode: "hosted",
                appConnected: connection !== null,
                device,
                subscription: { active: hosted.isActive(), activeUntil: hosted.activeUntil() },
              }
            : {
                version: BRIDGE_VERSION,
                appConnected: connection !== null,
                device,
                appleTVConfigured: appleTV.isConfigured,
                ...(appleTVPower ? { appleTVPower } : {}),
                ...(appleTVError ? { appleTVError } : {}),
              },
          app: appLink.state,
          assistantActivity: activityStatus(appLink.activity),
          ...(pendingApprovals.length > 0
            ? {
                pendingApprovals,
                approvalHint:
                  "An Apple TV is waiting for approval. Ask the user for the code shown on the TV and call ippytv_approve_device with it.",
              }
            : {}),
          ...(connection ? {} : { hint: notConnectedHint }),
        });
      }),
  );

  server.registerTool(
    "ippytv_list_groups",
    {
      title: "List channel groups",
      description: "List the channel groups (categories) of the active IPPYTV profile with channel counts, plus favourite and recent counts.",
      annotations: readOnly,
    },
    () => guarded(async () => json(await appLink.request("list_groups"))),
  );

  server.registerTool(
    "ippytv_list_channels",
    {
      title: "List channels",
      description:
        'List channels of the active profile: section "all", "favorites", "recent" or a group name. Returns id, number, name, group, isFavorite and the current programme. Paginate with offset/limit.',
      inputSchema: {
        section: z.string().min(1).max(200).default("all").describe('"all", "favorites", "recent" or a group name'),
        offset: z.number().int().min(0).default(0),
        limit: z.number().int().min(1).max(100).default(50),
      },
      annotations: readOnly,
    },
    ({ section, offset, limit }) =>
      guarded(async () => json(await appLink.request("list_channels", { section, offset, limit }))),
  );

  server.registerTool(
    "ippytv_search_channels",
    {
      title: "Search channels",
      description:
        "Find channels from what the user said: tolerant of typos, spacing (\"DR 1\" = \"DR1\"), numbers as words (\"dr one\"), quality (HD/FHD/4K) and country (\"Danish DR1 HD\", \"Swedish\"). Also matches what is on now/next in the guide (\"TV Avisen\"). Returns ranked candidates with baseName, country, quality, tags (markings such as RAW, Ultra, HEVC or Dolby, also when the source writes them in superscript like ᴿᴬᵂ), isBackup, group, isFavorite, isRecent, now, matchReason and score so you can tell versions apart. Use the returned id with other tools.",
      inputSchema: {
        query: z.string().min(1).max(200),
        limit: z.number().int().min(1).max(50).default(20),
      },
      annotations: readOnly,
    },
    ({ query, limit }) => guarded(async () => json(await appLink.request("search_channels", { query, limit }))),
  );

  server.registerTool(
    "ippytv_get_guide",
    {
      title: "Now and Next",
      description: "Get the programme guide (Now and Next with start/end times) for one channel, given its id or name.",
      inputSchema: { channel: z.string().min(1).max(200).describe("Channel id (c_…) or name") },
      annotations: readOnly,
    },
    ({ channel }) => guarded(async () => json(await appLink.request("get_guide", { channel }))),
  );
}

/**
 * Wakes the Apple TV and opens IPPYTV with a deep link. If tvOS refuses the
 * link (pyatv cannot always open a URL scheme), the app is opened by bundle id
 * instead, and the channel is sent over the app connection afterwards.
 */
async function launchIPPYTV(
  { appleTV, timeouts }: ToolContext,
  url: string,
  wake = true,
): Promise<"deep_link" | "bundle_id"> {
  if (wake) await appleTV.turnOn();
  try {
    await appleTV.launchUrl(url);
    return "deep_link";
  } catch (error) {
    if (fatal(error)) throw error;
  }
  await sleep(timeouts.launchRetryDelayMs);
  try {
    await appleTV.launchUrl(url);
    return "deep_link";
  } catch (error) {
    if (fatal(error)) throw error;
  }
  await appleTV.launchApp();
  return "bundle_id";
}

/** pyatv errors where trying another route is pointless. */
function fatal(error: unknown): boolean {
  return (
    !(error instanceof AppleTVError) ||
    error.code === "not_installed" ||
    error.code === "not_paired" ||
    error.code === "not_configured"
  );
}

type LaunchMethod = "deep_link" | "bundle_id";

interface FrontOutcome {
  /** true: the app reported itself in front. null: the app is too old to report it. */
  inFront: boolean | null;
  launchedWith: LaunchMethod;
  /** The Apple TV was woken (turn_on) because it was not on. */
  woke: boolean;
  appleTVPower: PowerState | null;
}

/**
 * Brings a running but covered or hidden IPPYTV to the front of the TV with
 * launch_app (deep link, otherwise bundle id) and waits for the app to report
 * itself in front. turn_on only when the Apple TV is not on: waking an awake
 * Apple TV can show tvOS' user picker. Never presses select, menu or other keys:
 * the bridge cannot see what a key press hits (the screen saver's menu, another
 * person's account).
 */
async function bringIPPYTVToFront(context: ToolContext, foreground: AppState["foreground"]): Promise<FrontOutcome> {
  const { appleTV, appLink, timeouts } = context;
  const since = Date.now();
  let appleTVPower: PowerState | null = null;
  try {
    appleTVPower = await appleTV.powerState();
  } catch (error) {
    if (fatal(error)) throw error;
  }
  const woke = appleTVPower !== "on";
  let launchedWith = await launchIPPYTV(context, OPEN_DEEP_LINK, woke);
  if (foreground !== "inactive" && foreground !== "background") {
    // Already in front, or an older app without the field: there is no
    // transition to wait for, so one short status call settles it.
    const fresh = await appLink.checkAlive(timeouts.aliveMs);
    const inFront = !fresh ? false : fresh.foreground === undefined ? null : fresh.foreground === "active";
    return { inFront, launchedWith, woke, appleTVPower };
  }
  let front = await appLink.waitForForeground(timeouts.frontMs, since);
  if (front.inFront === false) {
    await appleTV.launchApp();
    launchedWith = "bundle_id";
    front = await appLink.waitForForeground(timeouts.frontMs, since);
  }
  if (front.inFront === false && appLink.isConnected) {
    // A state may have been sent just before we started waiting; ask one last time.
    const fresh = await appLink.checkAlive(timeouts.aliveMs);
    if (fresh?.foreground === "active") front = { inFront: true, state: fresh };
  }
  return { inFront: front.inFront, launchedWith, woke, appleTVPower };
}

/** The truth about the TV that belongs to the app's latest state. */
function presenceFor({ appLink, appleTV }: ToolContext, state: AppState | null = appLink.state): TvPresence {
  return describeTvPresence({
    appConnected: appLink.isConnected,
    state,
    appleTVConfigured: appleTV.isConfigured,
    powerState: null,
  });
}

/**
 * The channel is on the TV: the requested channel plays with confirmed picture
 * full screen, and the app is in front. An older app without `foreground` is
 * confirmed as before.
 */
function isShowingChannel(state: AppState, channelID: string): boolean {
  const playback = state.playback;
  if (playback.channel?.id !== channelID || playback.state !== "playing") return false;
  if (state.foreground === undefined) return true;
  return state.foreground === "active" && state.screen === "player";
}

const COVER_HELP =
  "Ask the user to close what lies on top (for example press back on the remote, or pick their user in tvOS)";
const STILL_COVERED_HINT = `${COVER_HELP}, or call appletv_open_ippytv.`;
/**
 * When the bridge has already tried to bring the app forward itself (deep link
 * and bundle id, or pyatv failed along the way), appletv_open_ippytv would only
 * repeat the same.
 */
const FRONT_ATTEMPTED_HINT = `${COVER_HELP}. The bridge has already tried to bring IPPYTV forward without success; ask the user instead of trying again.`;

interface PlayOptions {
  via: "app" | "apple_tv_and_app";
  /** Runs once the app has accepted the channel and before playback is confirmed (e.g. bringing the app forward). */
  bringToFront?: () => Promise<FrontOutcome>;
  /** Why the bridge could not bring the app forward while it was covered. */
  cannotBringToFront?: string;
}

async function playConnected(context: ToolContext, channel: string, options: PlayOptions): Promise<CallToolResult> {
  const { appLink, timeouts } = context;
  let result: { channel?: Channel; state?: AppState };
  try {
    result = (await appLink.request("play_channel", { channel })) as { channel?: Channel; state?: AppState };
  } catch (error) {
    if (error instanceof AppRequestError && error.code === "ambiguous") {
      return ambiguousResult(error, { via: options.via });
    }
    throw error;
  }
  const resolved = result?.channel;
  if (!resolved?.id) return failure("IPPYTV did not confirm which channel was chosen.");
  let front: FrontOutcome | null = null;
  let frontError: string | null = null;
  if (options.bringToFront) {
    // The channel has already started, so a pyatv error here must not hide how it went.
    try {
      front = await options.bringToFront();
    } catch (error) {
      frontError = `The bridge could not bring IPPYTV forward: ${describeError(error)}`;
    }
  }
  const outcome = await appLink.waitForState((state) => isShowingChannel(state, resolved.id), timeouts.playConfirmMs);
  const state = outcome.state ?? result.state ?? null;
  const tv = presenceFor(context, state);
  const base = {
    channel: resolved,
    via: options.via,
    ...(front ? { front } : {}),
    ...(frontError ? { frontError } : {}),
    onScreen: tv.onScreen,
    tv,
    state,
  };
  if (outcome.matched) {
    const message =
      tv.onScreen === true
        ? `Now playing ${resolved.name} on the TV. Tell the people watching what is on and why with ippytv_show_message.`
        : `Now playing ${resolved.name} in IPPYTV (this app version cannot confirm that it is in front on the TV; update IPPYTV).`;
    return json({ ...base, confirmed: true, message });
  }
  const playback = state?.playback;
  const onChannel = playback?.channel?.id === resolved.id;
  if (onChannel && playback?.state === "failed") {
    return {
      ...json({
        ...base,
        confirmed: false,
        message: `IPPYTV could not play ${resolved.name}: ${playback.statusText ?? "playback failed"}. Find the cause with ippytv_diagnose_channel, and a working version with ippytv_find_alternatives.`,
      }),
      isError: true,
    };
  }
  if (tv.onScreen === false) {
    const started = onChannel && playback?.state === "playing";
    const what = started
      ? `${resolved.name} has started in IPPYTV, but is not on the TV.`
      : `${resolved.name} is selected in IPPYTV, but is not on the TV.`;
    const triedToBringForward = front !== null || frontError !== null;
    const hint =
      options.cannotBringToFront ??
      (context.hosted ? HOSTED_CANNOT_BRING_FORWARD : triedToBringForward ? FRONT_ATTEMPTED_HINT : STILL_COVERED_HINT);
    const help = [frontError, hint].filter(Boolean).join(" ");
    return json({ ...base, confirmed: false, message: `${what} ${tv.message} ${help}` });
  }
  const message = onChannel
    ? `${resolved.name} is selected, but playback is not confirmed yet (state: ${playback?.state}${
        playback?.statusText ? `, ${playback.statusText}` : ""
      }). Check again with ippytv_status or ippytv_screenshot.`
    : `The command was sent, but IPPYTV does not show ${resolved.name} yet (now: ${playbackSummary(state)}).`;
  return json({ ...base, confirmed: false, message });
}


function registerPlaybackTools(context: ToolContext): void {
  const { server, appLink, appleTV, hosted, guarded, notConnectedHint } = context;
  const { timeouts } = context;
  server.registerTool(
    "ippytv_play_channel",
    {
      title: "Play a channel",
      description:
        `Show a channel full screen in IPPYTV on the Apple TV, by id (best) or by what the user said ("dr one", "Danish DR1 HD"). ${
          hosted
            ? "Needs IPPYTV open on the Apple TV (this hosted connection cannot wake the TV or open the app); from the profile picker it opens the most recently used profile by itself."
            : "Works even when the Apple TV sleeps, IPPYTV is closed or shows the profile picker: it wakes the TV, opens the app and the most recently used profile by itself."
        } Versions of the same channel (HD, RAW, backup …) are chosen automatically; say a marking such as "DR1 raw" to get that version. Waits for confirmed playback and reports the real result. If several different channels fit, nothing is played and the answer has ambiguous=true with candidates: pick one by id or ask the user. If playback fails or stutters: ippytv_diagnose_channel, then ippytv_find_alternatives, then play the recommended id and tell the user which version you chose. Once a channel is confirmed on the TV, write one short sentence on the TV about what is on and why with ippytv_show_message.`,
      inputSchema: { channel: z.string().min(1).max(200).describe("Channel id (c_…) or name, e.g. \"DR1\"") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ channel }) =>
      guarded(async () => {
        // A connection that does not answer at once is dead and dropped, so the
        // path below wakes and opens the app instead of trusting stale state.
        const alive = appLink.isConnected ? await appLink.checkAlive(timeouts.aliveMs) : null;
        if (appLink.isConnected) {
          const foreground = (alive ?? appLink.state)?.foreground;
          if (foreground !== "inactive" && foreground !== "background") {
            return await playConnected(context, channel, { via: "app" });
          }
          if (hosted || !appleTV.isConfigured) {
            return await playConnected(context, channel, {
              via: "app",
              cannotBringToFront: hosted
                ? HOSTED_CANNOT_BRING_FORWARD
                : "The bridge cannot bring IPPYTV forward itself, because no Apple TV is configured (set IPPYTV_APPLETV, or the Claude Desktop extension's Apple TV setting). Ask the user to press back on the remote or open IPPYTV.",
            });
          }
          // The channel starts first, so it is ready when the app comes forward.
          return await playConnected(context, channel, {
            via: "apple_tv_and_app",
            bringToFront: () => bringIPPYTVToFront(context, foreground),
          });
        }
        if (hosted) return failure(notConnectedHint);
        if (!appleTV.isConfigured) {
          return failure(
            "IPPYTV is not connected to the bridge and no Apple TV is configured (set IPPYTV_APPLETV, or the Claude Desktop extension's Apple TV setting), so the channel cannot be started.",
          );
        }
        const launchedWith = await launchIPPYTV(context, buildPlayDeepLink(channel));
        const connected = await appLink.waitForConnection(timeouts.appConnectMs);
        if (!connected) {
          return json({
            confirmed: false,
            via: "apple_tv",
            launchedWith,
            message:
              launchedWith === "deep_link"
                ? "The command was sent to the Apple TV, but cannot be confirmed: IPPYTV did not connect to the bridge (Remote control may be off in IPPYTV)."
                : "IPPYTV was opened on the Apple TV, but did not connect to the bridge, so the channel could not be chosen (Remote control may be off in IPPYTV).",
          });
        }
        return await playConnected(context, channel, { via: "apple_tv_and_app" });
      }),
  );

  const actionToKey: Partial<Record<PlaybackAction, RemoteKey>> = {
    play: "play",
    pause: "pause",
    toggle: "play_pause",
    back: "menu",
  };

  server.registerTool(
    "ippytv_playback",
    {
      title: "Control playback",
      description:
        "Control the current IPPYTV playback: play, pause, toggle, stop (close the player) or back (leave full screen). Pausing an already paused channel changes nothing.",
      inputSchema: { action: z.enum(["play", "pause", "toggle", "stop", "back"]) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ action }) =>
      guarded(async () => {
        if (appLink.isConnected) return json(await appLink.request("playback", { action }));
        const key = actionToKey[action];
        if (hosted || !appleTV.isConfigured || !key) {
          return failure(
            action === "stop" && !hosted
              ? `"stop" needs IPPYTV to be connected to the bridge. ${notConnectedHint}`
              : notConnectedHint,
          );
        }
        await appleTV.press(key);
        return json({
          action,
          via: "apple_tv",
          confirmed: false,
          message: `Sent as a remote key press (${key}). It cannot be confirmed, because IPPYTV is not connected to the bridge.`,
        });
      }),
  );
}

/** Troubleshooting and alternative versions of a channel. */
function registerDiagnosticTools({ server, appLink, guarded }: ToolContext): void {
  server.registerTool(
    "ippytv_diagnose_channel",
    {
      title: "Diagnose a channel",
      description:
        "Explain why a channel does not work, or what is wrong while it plays, from measurements on the Apple TV: no response/timeout, rejected (401/403), rate limited (429), too many connections (509) or an expired account, provider placeholder clip, black (no video frames), frozen (picture stands still while the sound continues), out_of_sync (picture and sound apart: A/V sync measured against the player's audio clock and in the stream's own segment timestamps), multiple_players, stuttering (freezes, low presented frame rate, skipped frames, stalls, reconnects), unsupported format or compatibility fallback. Call it without arguments for the channel that is playing: one call returns findings with numbers, stream facts (video/audio codecs, resolution, frame rate, playlist and segment timestamps, keyframes), player measurements (presented fps, display Hz, freezes, video lag, audio output), a timeline over the session, recent events, the account status and a finished text in `report` to paste directly into a bug report for a developer. The app currently writes `report`, `summary` and the findings' messages in Danish; translate them for the user when needed. Next step when it is broken: ippytv_find_alternatives.",
      inputSchema: {
        channel: z.string().min(1).max(200).optional().describe("Channel id (c_…) or name; omit for the playing channel"),
      },
      annotations: readOnly,
    },
    ({ channel }) => guarded(async () => json(await appLink.request("diagnose_channel", channel ? { channel } : {}))),
  );

  server.registerTool(
    "ippytv_probe_channels",
    {
      title: "Check channels without playing them",
      description: `Check up to ${MAX_PROBE_CHANNELS} channels (ids) one after another with a single playlist request each, without touching what is playing. Status per channel: live (healthy sliding playlist), responding, placeholder (finished offline clip), http_error, timeout, unreachable, not_checkable (MPEG-TS cannot be checked without playing), connection_limit (the account's only connection is in use by the playing channel, or the provider answered 509) or not_checked (a channel plays and the account's connection limit is unknown, as for M3U playlists). For the last two, switch directly to a candidate or stop playback and check again; "note" explains why.`,
      inputSchema: {
        channels: z.array(z.string().min(1).max(200)).min(1).max(MAX_PROBE_CHANNELS).describe("Channel ids (c_…)"),
      },
      annotations: readOnly,
    },
    ({ channels }) => guarded(async () => json(await appLink.request("probe_channels", { channels }))),
  );

  server.registerTool(
    "ippytv_find_alternatives",
    {
      title: "Find a working version of a channel",
      description: `Find other versions of the same channel (other groups, countries, qualities, backups), check up to ${MAX_PROBE_CHANNELS} of them without disturbing playback, and return them ranked with status and what sets them apart. "recommended" is the best working id: play it with ippytv_play_channel and tell the user which version you chose, on the TV with ippytv_show_message. Defaults to the playing channel.`,
      inputSchema: {
        channel: z.string().min(1).max(200).optional().describe("Channel id (c_…) or name; omit for the playing channel"),
        probe: z.boolean().default(true).describe("Check the candidates (default true)"),
        max: z.number().int().min(1).max(MAX_PROBE_CHANNELS).default(MAX_PROBE_CHANNELS),
      },
      annotations: readOnly,
    },
    ({ channel, probe, max }) =>
      guarded(async () => {
        const target = channel ?? appLink.state?.playback.channel?.id;
        if (!target) {
          return failure("No channel is playing. Say which channel to find alternatives for.");
        }
        const variants = (await appLink.request("channel_variants", { channel: target, limit: 10 })) as ChannelVariantsResult;
        const candidates: ChannelCandidate[] = Array.isArray(variants?.variants) ? variants.variants : [];
        if (candidates.length === 0) {
          return json({
            channel: variants?.channel ?? null,
            alternatives: [],
            recommended: null,
            message: `There are no other versions of ${variants?.channel?.name ?? target} in the profile. Search more broadly with ippytv_search_channels.`,
          });
        }
        const tested = candidates.slice(0, max);
        let probes: ProbeChannelsResult | null = null;
        if (probe) {
          probes = (await appLink.request("probe_channels", { channels: tested.map((candidate) => candidate.id) })) as ProbeChannelsResult;
        }
        const byID = new Map<string, ProbeResult>((probes?.results ?? []).map((result) => [result.channel.id, result]));
        const ranked = candidates
          .map((candidate, order) => ({ candidate, order, probe: byID.get(candidate.id) ?? null }))
          .sort((left, right) => {
            const leftRank = left.probe ? PROBE_RANK[left.probe.status] ?? 7 : probe ? 4 : 0;
            const rightRank = right.probe ? PROBE_RANK[right.probe.status] ?? 7 : probe ? 4 : 0;
            return leftRank - rightRank || left.order - right.order;
          });
        const recommended = probe
          ? ranked.find((entry) => isPlayable(entry.probe?.status)) ??
            ranked.find((entry) => entry.probe?.status === "not_checkable" || entry.probe?.status === "not_hls")
          : ranked[0];
        const held = (probes?.results ?? []).some(
          (result) => result.status === "connection_limit" || result.status === "not_checked",
        );
        const message = !probe
          ? `Found ${candidates.length} other versions. They are not checked.`
          : recommended
            ? `${recommended.candidate.name} (${recommended.candidate.group}) appears to work${
                recommended.probe?.status === "live" ? "" : " (could not be fully checked without playing)"
              }. Play it with ippytv_play_channel and id ${recommended.candidate.id}, and tell the user which version you chose with ippytv_show_message.`
            : held
              ? `${
                  probes?.note ??
                  "The candidates are not checked, because the account's only connection is used by the playing channel."
                } Switch directly with ippytv_play_channel, or stop with ippytv_playback and call ippytv_find_alternatives again.`
              : "None of the checked versions answered with a live stream right now.";
        return json({
          channel: variants.channel,
          alternatives: ranked.map(({ candidate, probe: result }) => ({
            ...candidate,
            probe: result ? { status: result.status, message: result.message, httpStatus: result.httpStatus } : null,
          })),
          recommended: recommended?.candidate.id ?? null,
          account: probes?.account ?? null,
          note: probes?.note ?? null,
          message,
        });
      }),
  );
}

/** Profiles, favourites and refresh: the same paths as the buttons in the app. */
function registerLibraryTools({ server, appLink, guarded }: ToolContext): void {
  server.registerTool(
    "ippytv_list_profiles",
    {
      title: "List profiles",
      description:
        "List the IPPYTV profiles (accounts/playlists) on the Apple TV with id, name, type (xtream or m3u) and which one is active. Never includes addresses or logins.",
      annotations: readOnly,
    },
    () => guarded(async () => json((await appLink.request("list_profiles")) as ProfilesResult)),
  );

  server.registerTool(
    "ippytv_switch_profile",
    {
      title: "Switch profile",
      description:
        "Open another IPPYTV profile, by id (p_…) or name, like choosing it in the profile picker. Stops what is playing first when the profile changes, then shows its channel library. Refused while profile editing is open on the TV.",
      inputSchema: { profile: z.string().min(1).max(200).describe("Profile id (p_…) or name") },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ profile }) =>
      guarded(async () => {
        const result = (await appLink.request("switch_profile", { profile })) as SwitchProfileResult;
        const name = result?.profile?.name ?? profile;
        return json({
          ...result,
          message: result?.changed ? `IPPYTV now shows the profile ${name}.` : `The profile ${name} is already active.`,
        });
      }),
  );

  server.registerTool(
    "ippytv_set_favorite",
    {
      title: "Add or remove a favourite",
      description:
        "Mark a channel as favourite (favorite=true) or remove it (favorite=false), by id (best) or name. Setting the state it already has changes nothing. If several different channels fit, nothing changes and the answer has ambiguous=true with candidates.",
      inputSchema: {
        channel: z.string().min(1).max(200).describe("Channel id (c_…) or name"),
        favorite: z.boolean().describe("true to add, false to remove"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    ({ channel, favorite }) =>
      guarded(async () => {
        let result: SetFavoriteResult;
        try {
          result = (await appLink.request("set_favorite", { channel, favorite })) as SetFavoriteResult;
        } catch (error) {
          if (error instanceof AppRequestError && error.code === "ambiguous") {
            return json({
              changed: false,
              ambiguous: true,
              message: `${error.message} Pick one of the candidates and call ippytv_set_favorite with its id, or ask the user.`,
              candidates: error.candidates,
            });
          }
          throw error;
        }
        const name = result?.channel?.name ?? channel;
        const message = !result?.changed
          ? `${name} is already ${favorite ? "a favourite" : "not a favourite"}.`
          : favorite
            ? `${name} was added to favourites.`
            : `${name} was removed from favourites.`;
        return json({ ...result, message });
      }),
  );

  server.registerTool(
    "ippytv_refresh_library",
    {
      title: "Refresh channels and guide",
      description:
        "Reload the active profile's channel list and programme guide from the provider, like the refresh button in IPPYTV. Can take a minute for large playlists. A failed refresh keeps the last working channel list; the answer says what failed.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    () =>
      guarded(async () => {
        let result: RefreshLibraryResult;
        try {
          result = (await appLink.request("refresh_library")) as RefreshLibraryResult;
        } catch (error) {
          if (error instanceof AppRequestError && error.code === "timeout") {
            return failure(
              "IPPYTV did not answer in time. The refresh may still be running on the Apple TV; check again shortly with ippytv_status.",
            );
          }
          throw error;
        }
        return result?.refreshed === false ? { ...json(result), isError: true } : json(result);
      }),
  );
}

function registerScreenAndPairingTools(context: ToolContext): void {
  const { server, appLink, appleTV, guarded, timeouts } = context;
  server.registerTool(
    "ippytv_screenshot",
    {
      title: "Screenshot of IPPYTV",
      description:
        "Take a screenshot of IPPYTV's own window right now (menus, channel lists, or the playing channel with its live video frame). Returns a JPEG image plus metadata. The picture is drawn by the app, so it shows video even when the TV shows something else: trust it as what the TV shows only when tv.onScreen is true. When IPPYTV is covered (screen saver, tvOS' user picker) or not in front, the answer says so with a NOTE line.",
      inputSchema: { max_width: z.number().int().min(160).max(1920).default(1280) },
      annotations: readOnly,
    },
    ({ max_width }) =>
      guarded(async () => {
        const result = (await appLink.request("screenshot", { maxWidth: max_width, quality: 0.7 })) as ScreenshotResult;
        if (!result || result.mimeType !== "image/jpeg" || typeof result.data !== "string" || !result.data) {
          return failure("IPPYTV did not return a valid image.");
        }
        const tv = describeTvPresence({
          appConnected: true,
          state: appLink.state,
          foreground: result.foreground,
          appleTVConfigured: appleTV.isConfigured,
          powerState: null,
        });
        const metadata = sanitizeValue({
          width: result.width,
          height: result.height,
          screen: result.screen ?? null,
          videoIncluded: result.videoIncluded === true,
          videoReason: result.videoReason ?? null,
          foreground: result.foreground ?? null,
          tv,
        });
        const content: CallToolResult["content"] = [
          { type: "image", mimeType: "image/jpeg", data: result.data },
          { type: "text", text: JSON.stringify(metadata, null, 2) },
        ];
        if (tv.onScreen === false) {
          content.push({
            type: "text",
            text: sanitizeText(
              `NOTE: This image is IPPYTV's own window, not what the TV shows. ${tv.message} Do not tell the user that anything is on the TV.`,
            ),
          });
        }
        return { content };
      }),
  );

  // Hosted mode has no pairing: the subscription is the authorisation.
  const pairing = context.pairing;
  if (!pairing) return;

  server.registerTool(
    "ippytv_create_pairing_code",
    {
      title: "Create pairing code",
      description:
        "Create a one-time 6-digit code (valid 10 minutes) that the owner types into IPPYTV on the Apple TV to enable remote control. Give the code to the user.",
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    () =>
      guarded(async () => {
        const { code, expiresAt } = pairing.createCode();
        return json({
          code,
          expiresAt,
          instructions:
            'Open IPPYTV on the Apple TV → Profiles → Manage profiles → Remote control ("Fjernstyring") → Enter address manually ("Indtast adresse manuelt"), and type the bridge address and the code. The code works once, for 10 minutes. It is easier to choose the bridge on the TV and approve the code the TV shows with ippytv_approve_device.',
        });
      }),
  );

  server.registerTool(
    "ippytv_approve_device",
    {
      title: "Approve an Apple TV",
      description:
        "Approve the Apple TV that shows a 6-digit code in IPPYTV (Remote control (\"Fjernstyring\") → \"Forbind til <bridge name>\", Danish for \"Connect to …\"). Ask the user for the code on the TV. After approval the app connects by itself and stays paired, also after restarts.",
      inputSchema: { code: z.string().min(6).max(12).describe("The 6-digit code shown on the TV") },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ code }) =>
      guarded(async () => {
        const result = pairing.approve(code);
        if (!result.ok) {
          return failure(
            result.reason === "rate_limited"
              ? "Too many wrong codes in the last hour. Try again later, or pair with ippytv_create_pairing_code."
              : 'The code does not match any waiting Apple TV (or it has expired). Check the code on the TV, or press "Forbind" (Connect) again for a new code.',
          );
        }
        // The waiting connection notices the approval at its next check (at most half a second).
        const connected = new Promise<boolean>((resolve) => {
          const onConnect = () => {
            clearTimeout(timer);
            resolve(true);
          };
          const timer = setTimeout(() => {
            appLink.off("connected", onConnect);
            resolve(appLink.isConnected);
          }, timeouts.approveConnectMs);
          appLink.once("connected", onConnect);
        });
        const appConnected = await connected;
        return json({
          approved: true,
          deviceName: result.deviceName,
          appConnected,
          message: appConnected
            ? `${result.deviceName} is approved and connected. Remote control works now and reconnects by itself after restarts.`
            : `${result.deviceName} is approved. The app connects in a moment; check with ippytv_status.`,
        });
      }),
  );
}

function registerAppleTVTools(context: ToolContext): void {
  const { server, appLink, appleTV, guarded, timeouts } = context;
  server.registerTool(
    "appletv_power",
    {
      title: "Apple TV power",
      description: "Turn the Apple TV on (wake), off (sleep), or read its power state. Uses pyatv, works without IPPYTV.",
      inputSchema: { action: z.enum(["on", "off", "status"]) },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ action }) =>
      guarded(async () => {
        if (action === "on") {
          await appleTV.turnOn();
          return json({ action, ok: true, message: "The Apple TV is awake." });
        }
        if (action === "off") {
          await appleTV.turnOff();
          return json({ action, ok: true, message: "The Apple TV is asleep." });
        }
        return json({ action, powerState: await appleTV.powerState() });
      }),
  );

  server.registerTool(
    "appletv_open_ippytv",
    {
      title: "Open IPPYTV",
      description:
        "Bring IPPYTV to the front of the TV: wakes the Apple TV when it sleeps, opens IPPYTV, waits for it to connect to the bridge (needs remote control enabled in IPPYTV) and reports inFront and tv (what the TV shows). Use before catalog tools when the app is not connected, or when tv.showing is covered or not_in_front. Never presses remote keys.",
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    () =>
      guarded(async () => {
        const alive = appLink.isConnected ? await appLink.checkAlive(timeouts.aliveMs) : null;
        if (appLink.isConnected) {
          // Already running: bring it forward without waking an awake Apple TV.
          const front = await bringIPPYTVToFront(context, (alive ?? appLink.state)?.foreground);
          const tv = presenceFor(context);
          return json({
            opened: true,
            launchedWith: front.launchedWith,
            appConnected: appLink.isConnected,
            inFront: front.inFront,
            tv,
            message:
              front.inFront === true
                ? "IPPYTV is in front on the TV and connected to the bridge."
                : front.inFront === null
                  ? `IPPYTV is open and connected. ${tv.message}`
                  : `IPPYTV was opened, but is not in front on the TV. ${tv.message} ${COVER_HELP}.`,
            state: appLink.state,
          });
        }
        const since = Date.now();
        const launchedWith = await launchIPPYTV(context, OPEN_DEEP_LINK);
        const connected = await appLink.waitForConnection(timeouts.appConnectMs);
        const front = connected ? await appLink.waitForForeground(timeouts.frontMs, since) : null;
        const tv: TvPresence = connected
          ? presenceFor(context)
          : {
              onScreen: null,
              showing: "unknown",
              message: "IPPYTV did not connect to the bridge, so it cannot be seen what the TV shows.",
            };
        return json({
          opened: true,
          launchedWith,
          appConnected: connected,
          inFront: front ? front.inFront : null,
          tv,
          message: !connected
            ? "IPPYTV was opened on the Apple TV, but did not connect to the bridge (Remote control may be off in IPPYTV), so it cannot be confirmed that it is in front."
            : front?.inFront === false
              ? `IPPYTV is open and connected, but not in front on the TV. ${tv.message}`
              : "IPPYTV is open and connected to the bridge.",
          state: appLink.state,
        });
      }),
  );

  server.registerTool(
    "appletv_remote",
    {
      title: "Apple TV remote",
      description: "Press a Siri Remote button on the Apple TV (up, down, left, right, select, menu = back, home, play_pause, play, pause), optionally repeated.",
      inputSchema: {
        key: z.enum(REMOTE_KEYS),
        repeat: z.number().int().min(1).max(10).default(1),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    ({ key, repeat }) =>
      guarded(async () => {
        for (let index = 0; index < repeat; index += 1) await appleTV.press(key);
        return json({ key, repeat, ok: true });
      }),
  );
}
