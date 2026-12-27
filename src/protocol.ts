// Protocol v1 between the IPPYTV app and the bridge. See PROTOCOL.md; the Swift
// counterpart lives in Shared/Features/RemoteControl/Models/RemoteControlProtocol.swift.

export const PROTOCOL_VERSION = 1;

export type RejectReason =
  | "invalid_code"
  | "expired"
  | "rate_limited"
  | "unknown_token"
  | "protocol"
  | "replaced"
  /** Hosted mode: the IPPYTV Connect subscription is expired, revoked or not valid for this app. */
  | "subscription_inactive";

export type AppErrorCode =
  | "not_found"
  | "no_library"
  | "sensitive_screen"
  | "not_playing"
  | "busy"
  | "bad_request"
  | "unsupported"
  | "ambiguous"
  | "internal";

export type AppMethod =
  | "status"
  | "list_groups"
  | "list_channels"
  | "search_channels"
  | "get_guide"
  | "play_channel"
  | "playback"
  | "screenshot"
  | "diagnose_channel"
  | "probe_channels"
  | "channel_variants"
  | "list_profiles"
  | "switch_profile"
  | "set_favorite"
  | "refresh_library"
  | "set_activity"
  | "show_message"
  | "set_live_viewers";

export type PlaybackAction = "play" | "pause" | "toggle" | "stop" | "back";

export type PlaybackStateName =
  | "idle"
  | "connecting"
  | "buffering"
  | "playing"
  | "paused"
  | "retrying"
  | "failed";

export type AppScreen =
  | "launching"
  | "onboarding"
  | "profiles"
  | "library"
  | "player"
  | "profile_editor"
  | "football";

/**
 * Whether IPPYTV is what the Apple TV is showing: `active` in front, `inactive` covered
 * by system content (screen saver, the tvOS user picker, Control Center), `background`
 * on its way out (Home screen, another app, sleep).
 */
export type AppForeground = "active" | "inactive" | "background";

export interface Program {
  title: string;
  start: string;
  end: string;
}

export interface Channel {
  id: string;
  number: number;
  name: string;
  group: string;
  isFavorite: boolean;
  now: Program | null;
}

export type ChannelQuality = "SD" | "HD" | "FHD" | "UHD";

export type MatchReason = "id" | "exact" | "name" | "fuzzy" | "guide_now" | "guide_next" | "variant" | "search";

/** A channel with what sets it apart from other versions (search_channels, channel_variants, ambiguous). */
export interface ChannelCandidate extends Channel {
  baseName: string;
  country: string | null;
  quality: ChannelQuality | null;
  /**
   * Readable markers that tell versions apart, e.g. ["RAW"] or ["Ultra", "RAW", "Dolby"].
   * Also read when the source writes them in superscript (ᴿᴬᵂ). Older apps do not send the field.
   */
  tags?: string[];
  isBackup: boolean;
  isRecent: boolean;
  matchReason: MatchReason;
  score: number;
  guideMatch: Program | null;
}

export interface AccountStatus {
  auth: boolean;
  status: "active" | "expired" | "disabled" | "banned" | "unknown";
  expiresAt: string | null;
  activeConnections: number | null;
  maxConnections: number | null;
  atCapacity: boolean;
  updatedAt: string | null;
}

export type DiagnosisVerdict =
  | "ok"
  | "starting"
  | "not_playing"
  | "no_response"
  | "timeout"
  | "rejected"
  | "not_found"
  | "rate_limited"
  | "too_many_connections"
  | "server_error"
  | "offline"
  | "connection_lost"
  | "placeholder"
  | "no_video"
  | "frozen"
  | "out_of_sync"
  | "multiple_players"
  | "stuttering"
  | "unsupported_format"
  | "compatibility_fallback"
  | "unknown";

/** One concrete observation with its number. The app writes `message` in Danish. */
export interface DiagnosisFinding {
  code: string;
  severity: "info" | "warning" | "problem";
  message: string;
  value: number | null;
  unit: string | null;
}

export interface DiagnosisVideo {
  codec: string | null;
  width: number | null;
  height: number | null;
  resolution: string | null;
  nominalFrameRate: number | null;
  currentFrameRate: number | null;
}

export interface DiagnosisAudio {
  codec: string | null;
  channels: number | null;
  sampleRate: number | null;
}

/** The media playlist AVPlayer reloads; never a URI. */
export interface DiagnosisPlaylist {
  isMaster: boolean;
  variantCount: number | null;
  selectedVariantBandwidth: number | null;
  announcedCodecs: string[];
  version: number | null;
  targetDurationSeconds: number | null;
  mediaSequence: number | null;
  segmentCount: number;
  shortestSegmentSeconds: number | null;
  averageSegmentSeconds: number | null;
  longestSegmentSeconds: number | null;
  windowSeconds: number | null;
  discontinuities: number;
  programDateTime: boolean;
  independentSegments: boolean;
  endList: boolean;
  encrypted: boolean;
  container: string;
}

export interface DiagnosisSegmentStream {
  pid: number;
  streamType: string;
  codec: string;
  kind: string;
  pesCount: number;
  firstPTSSeconds: number | null;
  lastPTSSeconds: number | null;
  continuityErrors: number;
  ptsDiscontinuities: number;
}

/** The newest segment's transport stream: streams, timestamps, keyframes. */
export interface DiagnosisSegment {
  container: string;
  bytes: number;
  truncated: boolean;
  packets: number;
  syncLosses: number;
  complete: boolean;
  durationSeconds: number | null;
  streams: DiagnosisSegmentStream[];
  startsWithKeyframe: boolean | null;
  firstKeyframeOffsetSeconds: number | null;
  keyframeIntervalSeconds: number | null;
  keyframes: number;
  audioVideoOffsetSeconds: number | null;
  continuityErrors: number;
  ptsDiscontinuities: number;
}

/** Whether the stream itself was analysed, and why not. */
export interface DiagnosisInspection {
  status: string;
  reason: string | null;
  checkedAt: string | null;
  elapsedMs: number | null;
  requests: number;
  cached: boolean;
}

/** What the stream is: formats, playlist and segment facts. */
export interface DiagnosisStream {
  video: DiagnosisVideo | null;
  audio: DiagnosisAudio | null;
  playlist: DiagnosisPlaylist | null;
  segment: DiagnosisSegment | null;
  inspection: DiagnosisInspection;
}

/** What the screen showed against the player's (audio-driven) clock. */
export interface DiagnosisSync {
  observedSeconds: number;
  presentedFramesPerSecond: number | null;
  nominalFrameRate: number | null;
  displayRefreshHz: number | null;
  isAdvancing: boolean;
  secondsSinceLastNewFrame: number | null;
  currentFreezeSeconds: number | null;
  freezes: number;
  longestFreezeSeconds: number | null;
  skippedFrames: number;
  /** Counted during the last minute; these decide a `stuttering` verdict. */
  recentFreezes: number;
  recentSkippedFrames: number;
  /** Display-link gaps from a busy main thread; the frame after one is not judged. */
  measurementGaps: number;
  frameIntervalJitterMs: number | null;
  videoLagMs: number | null;
  medianVideoLagMs: number | null;
  maximumVideoLagMs: number | null;
  videoLagSamples: number;
}

export interface DiagnosisAudioOutput {
  ports: string[];
  latencyMs: number | null;
}

/** AVPlayer's newest access-log event, without URI or server address. */
export interface DiagnosisAccessLog {
  events: number;
  playbackType: string | null;
  serverAddressChanges: number | null;
  switchBitrateMbps: number | null;
  indicatedBitrateMbps: number | null;
  observedBitrateMbps: number | null;
  mediaRequests: number | null;
  downloadOverdue: number | null;
  segmentsDownloadedSeconds: number | null;
  durationWatchedSeconds: number | null;
  stalls: number | null;
  droppedFrames: number | null;
  startupSeconds: number | null;
}

export interface DiagnosisErrorLog {
  at: string | null;
  httpStatus: number | null;
  domain: string;
  code: number | null;
  comment: string | null;
}

/** What the player does: cadence, sync, audio output and its logs. */
export interface DiagnosisPlayback {
  engine: string;
  sync: DiagnosisSync | null;
  audioBeforeVideoSeconds: number | null;
  audioOutput: DiagnosisAudioOutput | null;
  activePlayers: number | null;
  bufferSeconds: number | null;
  targetBufferSeconds: number | null;
  liveDelaySeconds: number | null;
  reconnects: number;
  accessLog: DiagnosisAccessLog | null;
  errorLog: DiagnosisErrorLog[];
}

/** One five-second point of the channel session. */
export interface DiagnosisTimelinePoint {
  secondsSinceStart: number;
  phase: string;
  engine: string;
  bufferSeconds: number | null;
  targetBufferSeconds: number | null;
  networkMbps: number | null;
  mediaMbps: number | null;
  framesPerSecond: number | null;
  videoLagMs: number | null;
  freezes: number;
  stalls: number;
  reconnects: number;
  droppedFrames: number | null;
  liveDelaySeconds: number | null;
}

export interface DiagnosisEvent {
  at: string;
  /** Seconds since the channel was opened. */
  secondsSinceStart: number;
  kind: string;
  title: string;
  detail: string | null;
}

export interface ChannelDiagnosis {
  channel: Channel | null;
  isCurrent: boolean;
  state: PlaybackStateName;
  verdict: DiagnosisVerdict;
  summary: string;
  suggestion: string;
  engine: "apple" | "compatibility" | null;
  fallbackReason: string | null;
  httpStatus: number | null;
  technicalCode: string | null;
  host: string | null;
  transport: string | null;
  metrics: Record<string, number | string | null> | null;
  /** At most 20, newest last. */
  recentEvents: DiagnosisEvent[];
  account: AccountStatus | null;
  /** Concrete findings with numbers (Danish text from the app). */
  findings: DiagnosisFinding[];
  /** What the stream is: formats, playlist and segment (or why it was not analysed). */
  stream: DiagnosisStream | null;
  /** What the player does: cadence, audio/video sync, audio output and logs. */
  playback: DiagnosisPlayback | null;
  /** One point every 5 seconds, at most 72, across reconnects within the same channel session. */
  timeline: DiagnosisTimelinePoint[];
  /** Ready-made text report for a bug report (Danish, written by the app). */
  report: string;
}

export type ProbeStatus =
  | "live"
  | "responding"
  | "placeholder"
  | "http_error"
  | "timeout"
  | "unreachable"
  | "not_hls"
  | "not_checkable"
  | "connection_limit"
  | "not_checked"
  | "error";

export interface ProbeResult {
  channel: Channel;
  status: ProbeStatus;
  message: string;
  httpStatus: number | null;
  mediaSequence: number | null;
  targetDuration: number | null;
  segmentCount: number | null;
  responseMs: number | null;
}

export interface ProbeChannelsResult {
  results: ProbeResult[];
  account: AccountStatus | null;
  note: string | null;
}

export interface ChannelVariantsResult {
  channel: ChannelCandidate;
  variants: ChannelCandidate[];
}

/** A profile without server, playlist address, username or password. */
export interface Profile {
  /** "p_" + 24 hex characters. */
  id: string;
  name: string;
  method: "xtream" | "m3u";
  isActive: boolean;
}

export interface ProfilesResult {
  profiles: Profile[];
}

export interface SwitchProfileResult {
  profile: Profile;
  changed: boolean;
  state: AppState;
}

export interface SetFavoriteResult {
  channel: Channel;
  changed: boolean;
  favoritesCount: number;
}

export interface RefreshLibraryResult {
  refreshed: boolean;
  message: string;
  error: string | null;
  channelCount: number;
  groupCount: number;
  libraryUpdatedAt: string | null;
  guideAvailable: boolean;
  guideUpdatedAt: string | null;
  guideError: string | null;
}

/** "AI at work": the bridge tells the app that an assistant is controlling it. */
export interface SetActivityParams {
  active: boolean;
  /** Remaining seconds; the app clamps to 5–600 and uses 60 if the field is missing. */
  seconds?: number;
  /** Increases with every message; the app ignores a message that is not newer than the last one. */
  sequence: number;
}

export interface ActivityResult {
  active: boolean;
  /** Seconds until the app hides the indicator on its own; null when it is hidden. */
  expiresInSeconds: number | null;
}

/** "Assistant message": a short text the app writes out word by word on the TV and then hides by itself. */
export interface ShowMessageParams {
  /** One short sentence, already free of addresses. The app collapses whitespace and cuts it at 160 characters. */
  text: string;
  /** Increases with every message; the app ignores a message that is not newer than the last one. */
  sequence: number;
}

export interface ShowMessageResult {
  /** False when the app ignored it: a newer message is already shown, or the app is no longer connected. */
  shown: boolean;
  /** Seconds until the message has gone again (writing plus reading time); 0 when it was not shown. */
  visibleSeconds: number;
}

/**
 * Why what is playing cannot be shown live in a browser. `null` when it can.
 * The bridge sets `not_connected` and `app_outdated` itself; the rest come from the app.
 */
export type LiveShareReason =
  | "disabled"
  | "not_playing"
  | "direct"
  | "not_hls"
  | "compatibility_engine"
  | "unsupported_format";

export const LIVE_SHARE_REASONS: readonly LiveShareReason[] = [
  "disabled",
  "not_playing",
  "direct",
  "not_hls",
  "compatibility_engine",
  "unsupported_format",
];

/** "Show live in browser" on the Apple TV: whether the setting is on, and whether the playing channel can be shared. */
export interface LiveShareStatus {
  enabled: boolean;
  available: boolean;
  reason: LiveShareReason | null;
}

/** `set_live_viewers`: the bridge tells the app whether a browser is watching right now. */
export interface SetLiveViewersParams {
  active: boolean;
}

export interface SetLiveViewersResult {
  /** What the app now assumes. */
  active: boolean;
  /** The app is sending segments now (viewers, connected, and a channel that can be shared). */
  sharing: boolean;
  reason: LiveShareReason | null;
}

export interface AppPlayback {
  state: PlaybackStateName;
  statusText?: string;
  isFullscreen: boolean;
  channel: Channel | null;
  now: Program | null;
  next: Program | null;
}

export interface AppState {
  screen: AppScreen;
  profileName: string | null;
  libraryLoaded: boolean;
  channelCount: number;
  playback: AppPlayback;
  /** Missing in apps from before "Show live in browser". */
  liveShare?: LiveShareStatus;
  /** Missing in apps from before the visibility check; then the bridge cannot know whether the app is in front. */
  foreground?: AppForeground;
  updatedAt: string;
}

export interface ScreenshotResult {
  mimeType: string;
  data: string;
  width: number;
  height: number;
  screen?: string;
  videoIncluded: boolean;
  videoReason: string | null;
  /** The image is always IPPYTV's own window; this says whether it is also on the TV. */
  foreground?: AppForeground;
}

// App -> bridge
export interface PairMessage {
  type: "pair";
  protocol: number;
  code: string;
  deviceName?: string;
  platform?: string;
  appVersion?: string;
}

/** Reverse pairing: the bridge issues a code that the app shows and the owner approves. */
export interface PairRequestMessage {
  type: "pair_request";
  protocol: number;
  deviceName?: string;
  platform?: string;
  appVersion?: string;
}

export interface HelloMessage {
  type: "hello";
  protocol: number;
  token: string;
  deviceName?: string;
  platform?: string;
  appVersion?: string;
}

/**
 * Hosted mode (IPPYTV Connect): the app proves its subscription with the StoreKit 2
 * signed transaction (`Transaction.jwsRepresentation`) instead of a device token.
 */
export interface HostedHelloMessage {
  type: "hosted_hello";
  protocol: number;
  signedTransaction: string;
  deviceName?: string;
  platform?: string;
  appVersion?: string;
}

/** `POST /v1/connection` and `POST /v1/connection/rotate` on a hosted bridge. */
export interface HostedConnectionRequest {
  signedTransaction: string;
}

export interface HostedConnectionResponse {
  /** The household's personal MCP address. A secret: never log it. */
  mcpUrl: string;
  /** Where the Apple TV app connects (`wss://…/app`). */
  appUrl: string;
  activeUntil: string;
}

export type HostedConnectionError = "bad_request" | "subscription_inactive" | "too_large" | "rate_limited";

export interface ResponseMessage {
  type: "response";
  id: string;
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string; candidates?: ChannelCandidate[] };
}

export interface EventMessage {
  type: "event";
  event: string;
  data: unknown;
}

// Bridge -> app
export interface RequestMessage {
  type: "request";
  id: string;
  method: AppMethod;
  params: Record<string, unknown>;
}

export type BridgeToAppMessage =
  | { type: "paired"; token: string; deviceId: string }
  /** `activeUntil` is sent only by a hosted bridge: when the subscription period ends. */
  | { type: "welcome"; deviceId: string; bridgeVersion: string; activeUntil?: string }
  | { type: "rejected"; reason: RejectReason }
  | { type: "pairing_code"; code: string; expiresAt: string }
  | RequestMessage;

/** Remote ids: "c_" + 24 hex characters (truncated HMAC-SHA256 in the app). */
export const REMOTE_CHANNEL_ID = /^c_[0-9a-f]{24}$/;

export function isRemoteChannelId(value: string): boolean {
  return REMOTE_CHANNEL_ID.test(value.trim());
}

export function isAppState(value: unknown): value is AppState {
  if (!value || typeof value !== "object") return false;
  const state = value as Partial<AppState>;
  return (
    typeof state.screen === "string" &&
    !!state.playback &&
    typeof state.playback === "object" &&
    typeof state.playback.state === "string"
  );
}
