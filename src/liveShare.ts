import { createHash, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { AppNotConnectedError, AppRequestError, type AppLink, type Logger } from "./appLink.js";
import { LIVE_SHARE_REASONS, type AppState, type LiveShareReason, type PlaybackStateName, type Program } from "./protocol.js";
import { sanitizeValue } from "./sanitize.js";

// "Show live in browser". The app sends copies of the MPEG-TS segments AVPlayer
// fetches itself, and the bridge builds a sliding live HLS stream from them. The bridge
// never opens the channel at the provider itself. See PROTOCOL.md, "Live in browser"
// (#live-in-browser).

export const LIVE_INGEST_PATH = "/app/live/segments";
export const LIVE_PATH = "/live";
/** Number of segments in the playlist. */
export const LIVE_WINDOW_SEGMENTS = 6;
/** The bridge keeps a little more than the playlist, so a client can fetch a segment that just slid out. */
export const MAX_STORED_SEGMENTS = 8;
export const MAX_STORED_BYTES = 160 * 1024 * 1024;
export const MAX_SEGMENT_BYTES = 32 * 1024 * 1024;
const MAX_SHARE_ID_LENGTH = 64;
const MAX_SEGMENT_SECONDS = 60;

export interface SegmentMeta {
  /** The channel session in the app; a new id means a channel change. */
  share: string;
  /** The segment's position in the provider's playlist (EXT-X-MEDIA-SEQUENCE + index). */
  sequence: number;
  duration: number;
  /** The app saw a gap or a jump in the timestamps before this segment. */
  discontinuity: boolean;
}

interface StoredSegment {
  number: number;
  duration: number;
  discontinuity: boolean;
  data: Buffer;
  receivedAt: number;
}

export type IngestOutcome = "accepted" | "duplicate";

/**
 * The sliding window. The bridge numbers the segments itself, so
 * `EXT-X-MEDIA-SEQUENCE` never goes backwards, not even on a channel change.
 */
export class LiveShareHub extends EventEmitter {
  private segments: StoredSegment[] = [];
  private bytes = 0;
  private nextNumber = 0;
  /** Discontinuity tags that have slid out of the playlist. */
  private discontinuityBase = 0;
  private share: string | null = null;
  private lastSequence: number | null = null;
  private pendingDiscontinuity = false;

  constructor(private readonly now: () => number = Date.now) {
    super();
  }

  get segmentCount(): number {
    return this.segments.length;
  }

  get storedBytes(): number {
    return this.bytes;
  }

  ingest(meta: SegmentMeta, data: Buffer): IngestOutcome {
    if (meta.share !== this.share) {
      this.dropAll();
      this.share = meta.share;
      this.lastSequence = null;
    } else if (this.lastSequence !== null && !meta.discontinuity && meta.sequence <= this.lastSequence) {
      return "duplicate";
    } else if (this.lastSequence !== null && meta.sequence !== this.lastSequence + 1) {
      // A gap (lost segments) or a new numbering at the provider.
      this.pendingDiscontinuity = true;
    }
    // The very first segment in the bridge's lifetime has nothing to be discontinuous with.
    const discontinuity = (this.pendingDiscontinuity || meta.discontinuity) && this.nextNumber > 0;
    this.pendingDiscontinuity = false;
    this.lastSequence = meta.sequence;
    this.segments.push({
      number: this.nextNumber,
      duration: meta.duration,
      discontinuity,
      data,
      receivedAt: this.now(),
    });
    this.nextNumber += 1;
    this.bytes += data.length;
    while (this.segments.length > 1 && (this.segments.length > MAX_STORED_SEGMENTS || this.bytes > MAX_STORED_BYTES)) {
      this.evictOldest();
    }
    this.emit("segment");
    return "accepted";
  }

  /** Channel change, stop, disconnected app or no viewers: the window is emptied, and the next segment is discontinuous. */
  clear(): void {
    this.dropAll();
    this.share = null;
    this.lastSequence = null;
  }

  /** Empties the window if no segment has arrived within `maxAgeMs`. */
  clearIfStale(maxAgeMs: number): boolean {
    const newest = this.segments.at(-1);
    if (!newest || this.now() - newest.receivedAt <= maxAgeMs) return false;
    this.clear();
    return true;
  }

  segment(number: number): Buffer | undefined {
    return this.segments.find((segment) => segment.number === number)?.data;
  }

  /** The live playlist with the newest segments, or null when there is nothing to show. */
  playlist(): string | null {
    if (this.segments.length === 0) return null;
    const firstListed = Math.max(0, this.segments.length - LIVE_WINDOW_SEGMENTS);
    const listed = this.segments.slice(firstListed);
    const hiddenDiscontinuities = this.segments.slice(0, firstListed).filter((segment) => segment.discontinuity).length;
    const targetDuration = Math.max(1, ...listed.map((segment) => Math.ceil(segment.duration)));
    const lines = [
      "#EXTM3U",
      "#EXT-X-VERSION:3",
      `#EXT-X-TARGETDURATION:${targetDuration}`,
      `#EXT-X-MEDIA-SEQUENCE:${listed[0]!.number}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${this.discontinuityBase + hiddenDiscontinuities}`,
    ];
    for (const segment of listed) {
      if (segment.discontinuity) lines.push("#EXT-X-DISCONTINUITY");
      lines.push(`#EXTINF:${segment.duration.toFixed(3)},`, `seg/${segment.number}.ts`);
    }
    return `${lines.join("\n")}\n`;
  }

  private evictOldest(): void {
    const removed = this.segments.shift();
    if (!removed) return;
    this.bytes -= removed.data.length;
    if (removed.discontinuity) this.discontinuityBase += 1;
  }

  private dropAll(): void {
    if (this.segments.length === 0) return;
    while (this.segments.length > 0) this.evictOldest();
    this.pendingDiscontinuity = true;
  }
}

export interface LiveShareOptions {
  /** How long after the last playlist or segment GET a browser counts as a viewer. */
  viewerIdleMs: number;
  /** How long a playlist GET waits for the first segment when something is playing. */
  longPollMs: number;
  /** A window without new segments for this long is stale. */
  staleMs: number;
}

export const DEFAULT_LIVE_SHARE_OPTIONS: LiveShareOptions = {
  viewerIdleMs: 30_000,
  longPollMs: 12_000,
  staleMs: 60_000,
};

export type LiveVideoReason = LiveShareReason | "not_connected" | "app_outdated";

export interface LiveStatus {
  connected: boolean;
  playing: boolean;
  state: PlaybackStateName | null;
  channel: { id: string; name: string; number: number; group: string } | null;
  now: Program | null;
  next: Program | null;
  video: {
    available: boolean;
    reason: LiveVideoReason | null;
    /** A browser has fetched the playlist or a segment within 30 seconds. */
    viewers: boolean;
    /** There are segments in the window right now. */
    ready: boolean;
  };
  updatedAt: string | null;
}

const PLAYING_STATES: ReadonlySet<PlaybackStateName> = new Set(["connecting", "buffering", "playing", "paused", "retrying"]);

function isPlaying(state: AppState | null): boolean {
  return !!state?.playback.channel && PLAYING_STATES.has(state.playback.state);
}

/**
 * Ties the window to the app connection: tells the app when a browser is
 * watching (`set_live_viewers`), and empties the window on channel change, stop and disconnect.
 */
export class LiveShareService {
  readonly hub: LiveShareHub;
  private readonly options: LiveShareOptions;
  private viewers = false;
  private viewerTimer: NodeJS.Timeout | null = null;
  /** The connected app answered `unsupported` to `set_live_viewers`. */
  private appOutdated = false;
  private channelID: string | null = null;

  constructor(
    private readonly appLink: AppLink,
    options: Partial<LiveShareOptions> = {},
    private readonly log: Logger = () => {},
    hub: LiveShareHub = new LiveShareHub(),
  ) {
    this.hub = hub;
    this.options = { ...DEFAULT_LIVE_SHARE_OPTIONS, ...options };
    appLink.on("connected", () => {
      this.appOutdated = false;
      this.channelID = null;
      this.hub.clear();
      if (this.viewers) void this.signal(true);
    });
    appLink.on("disconnected", () => {
      this.channelID = null;
      this.hub.clear();
    });
    appLink.on("state", (state: AppState) => this.handleState(state));
    appLink.setHttpRoute(LIVE_INGEST_PATH, (request, response) => {
      void this.handleIngest(request, response);
    });
  }

  get viewersActive(): boolean {
    return this.viewers;
  }

  get longPollMs(): number {
    return this.options.longPollMs;
  }

  dispose(): void {
    if (this.viewerTimer) clearTimeout(this.viewerTimer);
    this.viewerTimer = null;
    this.hub.clear();
  }

  /** A browser fetched the playlist or a segment. */
  viewerSeen(): void {
    if (this.viewerTimer) clearTimeout(this.viewerTimer);
    this.viewerTimer = setTimeout(() => this.viewersGone(), this.options.viewerIdleMs);
    this.viewerTimer.unref();
    if (this.viewers) return;
    this.viewers = true;
    void this.signal(true);
  }

  /** Something the app can share is playing, so the first segment is on its way. */
  get canStream(): boolean {
    const state = this.appLink.state;
    return !this.appOutdated && isPlaying(state) && state?.liveShare?.available === true;
  }

  /** Waits for the first segment, at most `timeoutMs`. */
  waitForSegment(timeoutMs: number): Promise<boolean> {
    if (this.hub.segmentCount > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      const finish = (value: boolean) => {
        clearTimeout(timer);
        this.hub.off("segment", onSegment);
        this.appLink.off("disconnected", onGone);
        resolve(value);
      };
      const onSegment = () => finish(true);
      const onGone = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.hub.on("segment", onSegment);
      this.appLink.on("disconnected", onGone);
    });
  }

  playlist(): string | null {
    this.hub.clearIfStale(this.options.staleMs);
    return this.hub.playlist();
  }

  status(): LiveStatus {
    const connected = this.appLink.isConnected;
    const state = this.appLink.state;
    const playback = state?.playback ?? null;
    const channel = playback?.channel ?? null;
    let reason: LiveVideoReason | null;
    if (!connected) {
      reason = "not_connected";
    } else if (this.appOutdated || (state && !state.liveShare)) {
      reason = "app_outdated";
    } else if (!state || !state.liveShare) {
      reason = "not_playing";
    } else if (state.liveShare.available) {
      reason = null;
    } else {
      reason = LIVE_SHARE_REASONS.includes(state.liveShare.reason as LiveShareReason)
        ? (state.liveShare.reason as LiveShareReason)
        : "not_playing";
    }
    const status: LiveStatus = {
      connected,
      playing: isPlaying(state),
      state: playback?.state ?? null,
      channel: channel ? { id: channel.id, name: channel.name, number: channel.number, group: channel.group } : null,
      now: playback?.now ?? null,
      next: playback?.next ?? null,
      video: {
        available: reason === null,
        reason,
        viewers: this.viewers,
        ready: this.hub.segmentCount > 0,
      },
      updatedAt: this.appLink.stateUpdatedAt,
    };
    return sanitizeValue(status);
  }

  private viewersGone(): void {
    this.viewerTimer = null;
    if (!this.viewers) return;
    this.viewers = false;
    this.hub.clear();
    void this.signal(false);
  }

  private handleState(state: AppState): void {
    const channelID = isPlaying(state) ? (state.playback.channel?.id ?? null) : null;
    if (channelID !== this.channelID) {
      // Channel change or stop: old segments must not be shown as the new channel.
      if (this.channelID !== null || channelID === null) this.hub.clear();
      this.channelID = channelID;
    }
  }

  private async signal(active: boolean): Promise<void> {
    if (!this.appLink.isConnected || this.appOutdated) return;
    try {
      await this.appLink.request("set_live_viewers", { active });
    } catch (error) {
      if (error instanceof AppRequestError && error.code === "unsupported") {
        this.appOutdated = true;
        this.log("IPPYTV does not know set_live_viewers (older app); live in browser is not possible.");
        return;
      }
      if (error instanceof AppNotConnectedError) return;
      this.log(`set_live_viewers failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async handleIngest(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const reply = (status: number, message: string, drain = true) => {
      if (response.headersSent) return;
      response.writeHead(status, { "content-type": "text/plain; charset=utf-8", connection: "close" });
      response.end(`${message}\n`);
      // A rejected body is discarded so the client gets the answer; one that is too large is not read to the end.
      if (drain) request.resume();
    };
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      reply(405, "Only POST");
      return;
    }
    const token = /^Bearer\s+(.+)$/i.exec(request.headers.authorization ?? "")?.[1]?.trim() ?? "";
    const authorization = token ? this.appLink.uploadAuthorization(token) : "unknown_token";
    if (authorization === "unknown_token") {
      reply(401, "Unknown device");
      return;
    }
    if (authorization === "not_connected") {
      reply(409, "The device is not connected to the bridge");
      return;
    }
    if (!this.viewers) {
      reply(409, "Nobody is watching right now");
      return;
    }
    const meta = parseSegmentHeaders(request);
    if (!meta) {
      reply(400, "Missing or invalid X-IPPYTV headers");
      return;
    }
    const declared = Number(request.headers["content-length"] ?? Number.NaN);
    if (Number.isFinite(declared) && declared > MAX_SEGMENT_BYTES) {
      reply(413, "Segment too large", false);
      return;
    }
    const body = await readLimited(request, MAX_SEGMENT_BYTES);
    if (body === "too_large") {
      reply(413, "Segment too large", false);
      return;
    }
    if (body === null || body.length === 0) {
      reply(400, "Empty or interrupted segment");
      return;
    }
    // A channel change may have arrived while the body was being read.
    if (this.appLink.uploadAuthorization(token) !== "connected" || !this.viewers) {
      reply(409, "The device is not connected, or nobody is watching");
      return;
    }
    const outcome = this.hub.ingest(meta, body);
    response.writeHead(204, { "x-ippytv-ingest": outcome });
    response.end();
  }
}

function parseSegmentHeaders(request: IncomingMessage): SegmentMeta | null {
  const header = (name: string) => {
    const value = request.headers[name];
    return typeof value === "string" ? value.trim() : "";
  };
  const share = header("x-ippytv-share");
  const sequenceText = header("x-ippytv-sequence");
  const durationText = header("x-ippytv-duration");
  const discontinuityText = header("x-ippytv-discontinuity") || "0";
  if (!share || share.length > MAX_SHARE_ID_LENGTH || !/^[A-Za-z0-9-]+$/.test(share)) return null;
  if (!/^\d{1,15}$/.test(sequenceText)) return null;
  const duration = Number(durationText);
  if (!durationText || !Number.isFinite(duration) || duration <= 0 || duration > MAX_SEGMENT_SECONDS) return null;
  if (discontinuityText !== "0" && discontinuityText !== "1") return null;
  return { share, sequence: Number(sequenceText), duration, discontinuity: discontinuityText === "1" };
}

/** Reads the body, but at most `limit` bytes; stops without reading the rest when it is too large. */
function readLimited(request: IncomingMessage, limit: number): Promise<Buffer | "too_large" | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | "too_large" | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    request.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        request.pause();
        finish("too_large");
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => finish(Buffer.concat(chunks)));
    request.on("error", () => finish(null));
    request.on("close", () => finish(request.complete ? Buffer.concat(chunks) : null));
  });
}

// MARK: - Viewer HTTP

export interface LiveViewerOptions {
  host: string;
  port: number;
  /** Read on every request, so `live-url --rotate` takes effect immediately. */
  token: () => string | undefined;
  service: LiveShareService;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

function tokenMatches(candidate: string, token: string | undefined): boolean {
  return !!token && candidate.length > 0 && timingSafeEqual(digest(candidate), digest(token));
}

const CORS_HEADERS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, OPTIONS",
  "access-control-allow-headers": "Range",
  "access-control-expose-headers": "Content-Length, Content-Range, Accept-Ranges, Retry-After",
  "access-control-max-age": "600",
};

/** The URLs `ippytv-bridge live-url` prints. */
export function liveUrls(host: string, port: number, token: string): { playlist: string; status: string } {
  const shownHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const base = `http://${shownHost}:${port}${LIVE_PATH}/${encodeURIComponent(token)}`;
  return { playlist: `${base}/index.m3u8`, status: `${base}/status.json` };
}

/** Parses `bytes=a-b`, `bytes=a-` and `bytes=-n` (a single range). */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | "invalid" | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === "" && match[2] === "")) return "invalid";
  let start: number;
  let end: number;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "invalid";
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(match[1]);
    end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  }
  if (start >= size || start > end) return "invalid";
  return { start, end };
}

/**
 * `/live/<token>/index.m3u8`, `/live/<token>/seg/<n>.ts` and
 * `/live/<token>/status.json` on their own port. A wrong token gives 404.
 */
export async function startLiveViewerServer(options: LiveViewerOptions): Promise<{ server: Server; port: number }> {
  const { service } = options;
  const server = createServer((request, response) => {
    void handleViewerRequest(request, response, options.token(), service);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port, options.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return { server, port: (server.address() as AddressInfo).port };
}

async function handleViewerRequest(
  request: IncomingMessage,
  response: ServerResponse,
  token: string | undefined,
  service: LiveShareService,
): Promise<void> {
  const notFound = () => {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found\n");
  };
  let segments: string[];
  try {
    segments = new URL(request.url ?? "/", "http://bridge.invalid").pathname.split("/").filter(Boolean);
  } catch {
    notFound();
    return;
  }
  if (segments[0] !== LIVE_PATH.slice(1) || segments.length < 3) {
    notFound();
    return;
  }
  let candidate: string;
  try {
    candidate = decodeURIComponent(segments[1] ?? "");
  } catch {
    notFound();
    return;
  }
  if (!tokenMatches(candidate, token)) {
    notFound();
    return;
  }
  const resource = segments.slice(2).join("/");
  const method = request.method ?? "GET";
  if (method === "OPTIONS") {
    response.writeHead(204, CORS_HEADERS);
    response.end();
    return;
  }
  if (method !== "GET" && method !== "HEAD") {
    response.writeHead(405, { ...CORS_HEADERS, allow: "GET, HEAD, OPTIONS" });
    response.end();
    return;
  }

  if (resource === "status.json") {
    const body = JSON.stringify(service.status());
    response.writeHead(200, {
      ...CORS_HEADERS,
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "content-length": Buffer.byteLength(body),
    });
    response.end(method === "HEAD" ? undefined : body);
    return;
  }

  if (resource === "index.m3u8") {
    service.viewerSeen();
    let playlist = service.playlist();
    if (!playlist && method === "GET" && service.canStream) {
      // The app starts sending when it hears about the viewer; wait for the first segment.
      await service.waitForSegment(service.longPollMs);
      playlist = service.playlist();
    }
    if (response.destroyed) return;
    if (!playlist) {
      const status = service.status();
      response.writeHead(503, {
        ...CORS_HEADERS,
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        "retry-after": service.canStream ? "2" : "5",
      });
      response.end(method === "HEAD" ? undefined : `Nothing to show right now (${status.video.reason ?? "waiting for video"}).\n`);
      return;
    }
    response.writeHead(200, {
      ...CORS_HEADERS,
      "content-type": "application/vnd.apple.mpegurl",
      "cache-control": "no-cache, no-store",
      "content-length": Buffer.byteLength(playlist),
    });
    response.end(method === "HEAD" ? undefined : playlist);
    return;
  }

  const segmentMatch = /^seg\/(\d{1,15})\.ts$/.exec(resource);
  if (segmentMatch) {
    const data = service.hub.segment(Number(segmentMatch[1]));
    if (!data) {
      response.writeHead(404, { ...CORS_HEADERS, "content-type": "text/plain; charset=utf-8" });
      response.end("The segment is no longer in the window\n");
      return;
    }
    service.viewerSeen();
    const range = parseRange(request.headers.range, data.length);
    const headers: Record<string, string | number> = {
      ...CORS_HEADERS,
      "content-type": "video/mp2t",
      "accept-ranges": "bytes",
      "cache-control": "public, max-age=120, immutable",
    };
    if (range === "invalid") {
      response.writeHead(416, { ...headers, "content-range": `bytes */${data.length}` });
      response.end();
      return;
    }
    const body = range ? data.subarray(range.start, range.end + 1) : data;
    if (range) headers["content-range"] = `bytes ${range.start}-${range.end}/${data.length}`;
    headers["content-length"] = body.length;
    response.writeHead(range ? 206 : 200, headers);
    response.end(method === "HEAD" ? undefined : body);
    return;
  }

  notFound();
}
