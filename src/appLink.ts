import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { AssistantActivity } from "./assistantActivity.js";
import type { PairedDevice } from "./deviceStore.js";
import type { PairingService } from "./pairing.js";
import {
  PROTOCOL_VERSION,
  isAppState,
  type AppMethod,
  type AppState,
  type BridgeToAppMessage,
  type ChannelCandidate,
  type RejectReason,
  type SetActivityParams,
  type ShowMessageParams,
  type ShowMessageResult,
} from "./protocol.js";

export const BRIDGE_VERSION = "0.1.0";
export const APP_PATH = "/app";
export const MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

export interface AppLinkOptions {
  authTimeoutMs: number;
  pingIntervalMs: number;
  deadAfterMs: number;
  requestTimeoutMs: number;
  /** Catalogue methods and play_channel, which in the app wait up to 20 s for the profile's channels to load. */
  libraryRequestTimeoutMs: number;
  screenshotTimeoutMs: number;
  /** Channel probes: at most 5 sequential manifest GETs, each with the app's own time limit. */
  probeTimeoutMs: number;
  /** Channel list and guide refresh, profile switch, and play_channel from the profile picker, which may all fetch a list over the network. */
  refreshTimeoutMs: number;
  /** How often an Apple TV waiting for approval checks whether its code has been approved. */
  pairPollMs: number;
  /** `set_activity` and `show_message` are small messages with no work in the app. */
  activityRequestTimeoutMs: number;
  /**
   * `diagnose_channel`: account status from `player_api` and, for the playing channel,
   * up to three bounded sequential requests (playlist, variant and segment, each
   * at most 8 s) against the player's own stream address.
   */
  diagnoseTimeoutMs: number;
}

export const DEFAULT_APP_LINK_OPTIONS: AppLinkOptions = {
  authTimeoutMs: 5_000,
  pingIntervalMs: 20_000,
  deadAfterMs: 45_000,
  requestTimeoutMs: 10_000,
  libraryRequestTimeoutMs: 25_000,
  // The app waits up to half a second for a video frame and encodes a JPEG.
  screenshotTimeoutMs: 12_000,
  probeTimeoutMs: 90_000,
  refreshTimeoutMs: 180_000,
  pairPollMs: 500,
  activityRequestTimeoutMs: 3_000,
  diagnoseTimeoutMs: 60_000,
};

export type Logger = (message: string) => void;

/** The app is not connected to the bridge. */
export class AppNotConnectedError extends Error {
  constructor(
    message = "IPPYTV is not connected to the bridge. Open IPPYTV on the Apple TV with remote control turned on, then try again.",
  ) {
    super(message);
    this.name = "AppNotConnectedError";
  }
}

/** An error reported by the app, or a request timeout. */
export class AppRequestError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** Candidates when the app answers `ambiguous`. */
    readonly candidates: ChannelCandidate[] = [],
  ) {
    super(message);
    this.name = "AppRequestError";
  }
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface ActiveConnection {
  socket: WebSocket;
  device: PairedDevice;
  /** SHA-256 of the device token, so segment uploads can be checked without reading the state file. */
  tokenDigest: Buffer;
  appVersion: string | null;
  connectedAt: string;
  lastPongAt: number;
}

/** How sending "AI at work" to the app went. */
export type ActivityPushOutcome = "shown" | "not_connected" | "unsupported" | "failed";

/**
 * How sending an assistant message to the app went. `superseded`: the app
 * ignored it because a newer message was already on the TV.
 */
export type MessagePushOutcome = ActivityPushOutcome | "superseded";

export interface MessagePushResult {
  outcome: MessagePushOutcome;
  /** Seconds until the app hides the message by itself; 0 when it was not shown. */
  visibleSeconds: number;
}

/** Plain HTTP requests on the app port (e.g. `POST /app/live/segments`). */
export type AppHttpHandler = (request: IncomingMessage, response: ServerResponse) => void;

/** Who a Bearer token on the app port belongs to. */
export type UploadAuthorization = "connected" | "not_connected" | "unknown_token";

export interface AppConnectionInfo {
  deviceId: string;
  deviceName: string;
  platform: string | null;
  appVersion: string | null;
  connectedAt: string;
}

/**
 * The WebSocket endpoint `/app` that IPPYTV connects out to. Only paired
 * devices (or a device with a valid one-time code) are allowed to stay.
 */
export class AppLink extends EventEmitter {
  private readonly options: AppLinkOptions;
  private httpServer: Server | null = null;
  private wss: WebSocketServer | null = null;
  private active: ActiveConnection | null = null;
  private pending = new Map<string, PendingRequest>();
  private nextRequestID = 1;
  private pingTimer: NodeJS.Timeout | null = null;
  private latestState: AppState | null = null;
  private latestStateAt: string | null = null;
  /** When the latest state arrived (ms), so a waiting playback only counts new states. */
  private latestStateReceivedMs = 0;
  /**
   * "AI at work". Lives here because `createMcpServer` is called once per
   * MCP session, while there is only one app connection and one TV.
   */
  readonly activity: AssistantActivity;
  private activitySequence = 0;
  /** False when the connected app has answered `unsupported` to `set_activity`. */
  private activitySupported = true;
  private latestActivityPush: Promise<ActivityPushOutcome> = Promise.resolve("not_connected");
  private messageSequence = 0;
  /** False when the connected app has answered `unsupported` to `show_message`. */
  private messageSupported = true;
  private readonly httpRoutes = new Map<string, AppHttpHandler>();

  constructor(
    /** Null in hosted mode, where the gateway authenticates the socket before `attach`. */
    private readonly pairing: PairingService | null,
    options: Partial<AppLinkOptions> = {},
    private readonly log: Logger = () => {},
    activity: AssistantActivity = new AssistantActivity(),
  ) {
    super();
    this.options = { ...DEFAULT_APP_LINK_OPTIONS, ...options };
    this.activity = activity;
    this.activity.on("change", () => {
      this.latestActivityPush = this.pushActivity();
    });
  }

  /** Turns on "AI at work" and reports whether the app confirmed it. */
  startAssistantActivity(idleMs?: number): Promise<ActivityPushOutcome> {
    this.activity.start(idleMs);
    return this.latestActivityPush;
  }

  /** Turns off "AI at work". Idempotent: the app is told again even if it was already off. */
  endAssistantActivity(): Promise<ActivityPushOutcome> {
    if (this.activity.isActive) {
      this.activity.end();
      return this.latestActivityPush;
    }
    this.latestActivityPush = this.pushActivity();
    return this.latestActivityPush;
  }

  /** Sends the current state to the app. Errors are swallowed: they must never break a tool. */
  private async pushActivity(): Promise<ActivityPushOutcome> {
    if (!this.isConnected) return "not_connected";
    if (!this.activitySupported) return "unsupported";
    const snapshot = this.activity.snapshot();
    const params: SetActivityParams = {
      active: snapshot.active,
      seconds: Math.ceil(snapshot.remainingMs / 1000),
      sequence: ++this.activitySequence,
    };
    const socket = this.active?.socket;
    try {
      await this.request("set_activity", { ...params });
      return "shown";
    } catch (error) {
      if (error instanceof AppNotConnectedError) return "not_connected";
      if (error instanceof AppRequestError && error.code === "unsupported") {
        if (this.active?.socket === socket) this.activitySupported = false;
        this.log("IPPYTV does not know set_activity (older app); the AI indicator is not shown.");
        return "unsupported";
      }
      this.log(`set_activity failed: ${error instanceof Error ? error.message : String(error)}`);
      return "failed";
    }
  }

  /**
   * Shows a short assistant message on the TV. A message is an event, not a
   * state: without a connected app nothing is queued for later. Errors are
   * reported as an outcome and never thrown.
   */
  async showAssistantMessage(text: string): Promise<MessagePushResult> {
    const notShown = (outcome: MessagePushOutcome): MessagePushResult => ({ outcome, visibleSeconds: 0 });
    if (!this.isConnected) return notShown("not_connected");
    if (!this.messageSupported) return notShown("unsupported");
    const params: ShowMessageParams = { text, sequence: ++this.messageSequence };
    const socket = this.active?.socket;
    try {
      const result = (await this.request("show_message", { ...params })) as Partial<ShowMessageResult> | null;
      if (result?.shown !== true) return notShown("superseded");
      const seconds = Number(result.visibleSeconds);
      return { outcome: "shown", visibleSeconds: Number.isFinite(seconds) && seconds > 0 ? Math.ceil(seconds) : 0 };
    } catch (error) {
      if (error instanceof AppNotConnectedError) return notShown("not_connected");
      if (error instanceof AppRequestError && error.code === "unsupported") {
        if (this.active?.socket === socket) this.messageSupported = false;
        this.log("IPPYTV does not know show_message (older app); assistant messages are not shown.");
        return notShown("unsupported");
      }
      // Only the length: the text is the assistant's and may be personal.
      this.log(`show_message (${text.length} characters) failed: ${error instanceof Error ? error.message : String(error)}`);
      return notShown("failed");
    }
  }

  async start(host: string, port: number): Promise<number> {
    const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
    const server = createServer((request, response) => {
      let path = "/";
      try {
        path = new URL(request.url ?? "/", "http://bridge.invalid").pathname;
      } catch {
        // Invalid address: 404 below.
      }
      const route = this.httpRoutes.get(path);
      if (route) {
        route(request, response);
        return;
      }
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("Not found\n");
    });
    server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      const path = new URL(request.url ?? "/", "http://bridge.invalid").pathname;
      if (path !== APP_PATH) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => this.handleConnection(ws, request));
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve();
      });
    });
    this.httpServer = server;
    this.wss = wss;
    this.startHeartbeat();
    return (server.address() as AddressInfo).port;
  }

  private startHeartbeat(): void {
    if (this.pingTimer) return;
    this.pingTimer = setInterval(() => this.heartbeat(), this.options.pingIntervalMs);
    this.pingTimer.unref();
  }

  /**
   * Hosted mode: takes over a socket that the gateway has already authenticated
   * (and answered with `welcome`). From here on it behaves exactly like a paired
   * connection: requests, state events, heartbeat and `replaced`.
   */
  attach(socket: WebSocket, device: PairedDevice, appVersion: string | null): void {
    this.startHeartbeat();
    socket.on("error", () => {});
    socket.on("pong", () => {
      if (this.active?.socket === socket) this.active.lastPongAt = Date.now();
    });
    socket.on("close", () => {
      if (this.active?.socket === socket) {
        this.log(`App disconnected: ${this.active.device.name}.`);
        this.dropActive(new AppNotConnectedError("The connection to IPPYTV was lost."));
      }
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (this.active?.socket !== socket || isBinary) return;
      const message = parseJSON(data);
      if (message) this.handleAppMessage(message);
    });
    // No device token in hosted mode; segment uploads are not offered there.
    this.activate(socket, device, appVersion, randomBytes(32).toString("base64url"));
  }

  /** Ends the active connection with `rejected` (e.g. `subscription_inactive`), close code 4003. */
  rejectActive(reason: RejectReason, message: string): void {
    const active = this.active;
    if (!active) return;
    this.send(active.socket, { type: "rejected", reason });
    active.socket.close(4003, reason);
    setTimeout(() => active.socket.terminate(), 1_000).unref();
    this.dropActive(new AppNotConnectedError(message));
  }

  async stop(): Promise<void> {
    this.activity.dispose();
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    this.dropActive(new AppNotConnectedError("The bridge is shutting down."));
    for (const client of this.wss?.clients ?? []) client.terminate();
    this.wss?.close();
    this.wss = null;
    const server = this.httpServer;
    this.httpServer = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }

  /** Adds a plain HTTP endpoint on the app port next to the WebSocket. */
  setHttpRoute(path: string, handler: AppHttpHandler): void {
    this.httpRoutes.set(path, handler);
  }

  /**
   * Checks a Bearer token from the app: does it belong to the device that is
   * connected right now, another paired device, or none?
   */
  uploadAuthorization(token: string): UploadAuthorization {
    const active = this.isConnected ? this.active : null;
    if (active && token.length > 0 && timingSafeEqual(tokenDigest(token), active.tokenDigest)) return "connected";
    return this.pairing?.findDevice(token) ? "not_connected" : "unknown_token";
  }

  get isConnected(): boolean {
    return this.active !== null && this.active.socket.readyState === WebSocket.OPEN;
  }

  get connection(): AppConnectionInfo | null {
    if (!this.active) return null;
    return {
      deviceId: this.active.device.id,
      deviceName: this.active.device.name,
      platform: this.active.device.platform ?? null,
      appVersion: this.active.appVersion,
      connectedAt: this.active.connectedAt,
    };
  }

  get state(): AppState | null {
    return this.isConnected ? this.latestState : null;
  }

  get stateUpdatedAt(): string | null {
    return this.isConnected ? this.latestStateAt : null;
  }

  /** Sends a request to the app and waits for the answer. */
  request(method: AppMethod, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<unknown> {
    const active = this.active;
    if (!active || active.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new AppNotConnectedError());
    }
    const id = `r${this.nextRequestID++}`;
    const timeout = timeoutMs ?? this.timeoutFor(method);
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(
          new AppRequestError(
            "timeout",
            "IPPYTV did not respond in time. Check that the Apple TV is awake and IPPYTV is open, then try again.",
          ),
        );
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.send(active.socket, { type: "request", id, method, params });
    });
  }

  private timeoutFor(method: AppMethod): number {
    switch (method) {
      case "screenshot":
        return this.options.screenshotTimeoutMs;
      case "set_activity":
      case "show_message":
      case "set_live_viewers":
        return this.options.activityRequestTimeoutMs;
      case "probe_channels":
        return this.options.probeTimeoutMs;
      case "refresh_library":
      case "switch_profile":
        return this.options.refreshTimeoutMs;
      case "play_channel":
        // From the profile picker (or while the app is starting) the app opens the
        // most recently used profile itself, which may fetch a channel list over the network.
        // Right after connecting, the state has often not arrived yet.
        return this.appMayOpenProfile() ? this.options.refreshTimeoutMs : this.options.libraryRequestTimeoutMs;
      case "list_groups":
      case "list_channels":
      case "search_channels":
      case "get_guide":
      case "channel_variants":
      case "set_favorite":
        return this.options.libraryRequestTimeoutMs;
      case "diagnose_channel":
        return this.options.diagnoseTimeoutMs;
      default:
        return this.options.requestTimeoutMs;
    }
  }

  private appMayOpenProfile(): boolean {
    const screen = this.latestState?.screen;
    return screen === undefined || screen === "profiles" || screen === "launching";
  }

  /**
   * Asks the app for its state right now, with a short limit. If it does not answer
   * in time, the connection is dead (e.g. an app tvOS suspended before TCP
   * noticed): it is dropped as on a missed ping, and null is returned.
   * An error answer from the app means it is alive; then the latest state
   * is returned.
   */
  async checkAlive(timeoutMs = 5_000): Promise<AppState | null> {
    const active = this.active;
    if (!active || !this.isConnected) return null;
    try {
      const result = await this.request("status", {}, timeoutMs);
      if (isAppState(result) && this.active === active) this.recordState(result);
      return this.state;
    } catch (error) {
      if (error instanceof AppRequestError && error.code === "timeout") {
        if (this.active === active) {
          this.log(`App not answering status: ${active.device.name}. Disconnecting.`);
          active.socket.terminate();
          this.dropActive(new AppNotConnectedError("IPPYTV stopped responding."));
        }
        return null;
      }
      if (error instanceof AppNotConnectedError) return null;
      return this.state;
    }
  }

  /**
   * Waits for a state received after `since` that says the app is in front.
   * Survives a new connection replacing the old one. `inFront` is null when
   * the app is too old to report it.
   */
  waitForForeground(timeoutMs: number, since: number): Promise<{ inFront: boolean | null; state: AppState | null }> {
    const verdict = (state: AppState | null): boolean | null | undefined => {
      if (!state || this.latestStateReceivedMs < since) return undefined;
      if (state.foreground === undefined) return null;
      return state.foreground === "active" ? true : undefined;
    };
    const current = verdict(this.state);
    if (current !== undefined) return Promise.resolve({ inFront: current, state: this.state });
    return new Promise((resolve) => {
      const finish = (inFront: boolean | null) => {
        clearTimeout(timer);
        this.off("state", onState);
        resolve({ inFront, state: this.state });
      };
      const onState = () => {
        const result = verdict(this.state);
        if (result !== undefined) finish(result);
      };
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.on("state", onState);
    });
  }

  /** Waits for an app to connect. Returns at once if one already is. */
  waitForConnection(timeoutMs: number): Promise<boolean> {
    if (this.isConnected) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const onConnect = () => {
        clearTimeout(timer);
        resolve(true);
      };
      const timer = setTimeout(() => {
        this.off("connected", onConnect);
        resolve(false);
      }, timeoutMs);
      this.once("connected", onConnect);
    });
  }

  /** Waits for a state event that satisfies the predicate (checks the latest one first). */
  waitForState(
    predicate: (state: AppState) => boolean,
    timeoutMs: number,
  ): Promise<{ matched: boolean; state: AppState | null }> {
    const current = this.state;
    if (current && predicate(current)) return Promise.resolve({ matched: true, state: current });
    return new Promise((resolve) => {
      const finish = (matched: boolean) => {
        clearTimeout(timer);
        this.off("state", onState);
        this.off("disconnected", onDisconnect);
        resolve({ matched, state: this.state });
      };
      const onState = (state: AppState) => {
        if (predicate(state)) finish(true);
      };
      const onDisconnect = () => finish(false);
      const timer = setTimeout(() => finish(false), timeoutMs);
      this.on("state", onState);
      this.on("disconnected", onDisconnect);
    });
  }

  private handleConnection(socket: WebSocket, request: IncomingMessage): void {
    const remote = request.socket.remoteAddress ?? "unknown";
    let authenticated = false;
    const authTimer = setTimeout(() => {
      if (!authenticated) {
        this.log(`Closing unauthenticated connection from ${remote} (no handshake).`);
        socket.close(4001, "auth_timeout");
        setTimeout(() => socket.terminate(), 1_000).unref();
      }
    }, this.options.authTimeoutMs);

    socket.on("error", () => {});
    socket.on("pong", () => {
      if (this.active?.socket === socket) this.active.lastPongAt = Date.now();
    });
    socket.on("close", () => {
      clearTimeout(authTimer);
      if (this.active?.socket === socket) {
        this.log(`App disconnected: ${this.active.device.name}.`);
        this.dropActive(new AppNotConnectedError("The connection to IPPYTV was lost."));
      }
    });

    let awaitingApproval = false;
    socket.on("message", (data: RawData, isBinary: boolean) => {
      const message = isBinary ? null : parseJSON(data);
      if (awaitingApproval) return;
      if (!authenticated) {
        clearTimeout(authTimer);
        if (message?.type === "pair_request" && message.protocol === PROTOCOL_VERSION && this.pairing) {
          awaitingApproval = true;
          this.awaitApproval(socket, message, () => {
            awaitingApproval = false;
            authenticated = true;
          });
          return;
        }
        const device = this.authenticate(socket, message);
        if (!device) return;
        authenticated = true;
        this.activate(socket, device.device, device.appVersion, device.token);
        return;
      }
      if (this.active?.socket !== socket || !message) return;
      this.handleAppMessage(message);
    });
  }

  /**
   * Reverse pairing: the bridge issues a code, the app shows it on the TV, and
   * the connection waits (at most 10 minutes) until the owner approves the code.
   */
  private awaitApproval(socket: WebSocket, message: Record<string, unknown>, onApproved: () => void): void {
    const pairing = this.pairing;
    if (!pairing) return;
    const deviceName = typeof message.deviceName === "string" ? message.deviceName : undefined;
    const platform = typeof message.platform === "string" ? message.platform : undefined;
    const appVersion = typeof message.appVersion === "string" ? message.appVersion.slice(0, 40) : null;
    const reject = (reason: RejectReason) => {
      this.send(socket, { type: "rejected", reason });
      socket.close(4003, reason);
      setTimeout(() => socket.terminate(), 1_000).unref();
    };
    const request = pairing.createRequest(deviceName, platform);
    if (!request.ok) {
      this.log(`Pairing request rejected (${request.reason}).`);
      reject(request.reason);
      return;
    }
    this.log(`Apple TV waiting for approval: ${deviceName ?? "unknown"}.`);
    this.send(socket, { type: "pairing_code", code: request.code, expiresAt: request.expiresAt });
    this.emit("pair_request");

    let finished = false;
    const stop = () => {
      finished = true;
      clearInterval(poll);
    };
    const poll = setInterval(() => {
      if (finished) return;
      if (socket.readyState !== WebSocket.OPEN) {
        stop();
        pairing.cancelRequest(request.id);
        return;
      }
      const status = pairing.completeRequest(request.id);
      if (status.status === "pending") return;
      stop();
      if (status.status === "gone") {
        reject("expired");
        return;
      }
      this.log(`New device paired: ${status.device.name} (${status.device.id}).`);
      this.send(socket, { type: "paired", token: status.token, deviceId: status.device.id });
      onApproved();
      this.activate(socket, status.device, appVersion, status.token);
    }, this.options.pairPollMs);
    poll.unref();
    socket.once("close", () => {
      if (finished) return;
      stop();
      pairing.cancelRequest(request.id);
    });
  }

  private authenticate(
    socket: WebSocket,
    message: Record<string, unknown> | null,
  ): { device: PairedDevice; appVersion: string | null; token: string } | null {
    const reject = (reason: RejectReason) => {
      this.send(socket, { type: "rejected", reason });
      socket.close(4003, reason);
      setTimeout(() => socket.terminate(), 1_000).unref();
      return null;
    };
    if (!message || message.protocol !== PROTOCOL_VERSION || !this.pairing) return reject("protocol");
    const deviceName = typeof message.deviceName === "string" ? message.deviceName : undefined;
    const platform = typeof message.platform === "string" ? message.platform : undefined;
    const appVersion = typeof message.appVersion === "string" ? message.appVersion.slice(0, 40) : null;

    if (message.type === "pair") {
      const code = typeof message.code === "string" ? message.code : "";
      const result = this.pairing.attempt(code, deviceName, platform);
      if (!result.ok) {
        this.log(`Pairing rejected (${result.reason}).`);
        return reject(result.reason);
      }
      this.log(`New device paired: ${result.device.name} (${result.device.id}).`);
      this.send(socket, { type: "paired", token: result.token, deviceId: result.device.id });
      return { device: result.device, appVersion, token: result.token };
    }

    if (message.type === "hello") {
      const token = typeof message.token === "string" ? message.token : "";
      const device = this.pairing.authenticate(token);
      if (!device) {
        this.log("Connection rejected: unknown device token.");
        return reject("unknown_token");
      }
      this.send(socket, { type: "welcome", deviceId: device.id, bridgeVersion: BRIDGE_VERSION });
      return { device, appVersion, token };
    }

    return reject("protocol");
  }

  private activate(socket: WebSocket, device: PairedDevice, appVersion: string | null, token: string): void {
    const previous = this.active;
    if (previous && previous.socket !== socket) {
      this.send(previous.socket, { type: "rejected", reason: "replaced" });
      previous.socket.close(4000, "replaced");
      this.dropActive(new AppNotConnectedError("The connection was replaced by a newer one."));
    }
    this.active = {
      socket,
      device,
      tokenDigest: tokenDigest(token),
      appVersion,
      connectedAt: new Date().toISOString(),
      lastPongAt: Date.now(),
    };
    this.latestState = null;
    this.latestStateAt = null;
    this.activitySupported = true;
    this.messageSupported = true;
    this.log(`App connected: ${device.name}.`);
    this.emit("connected", this.connection);
    // The app clears the indicator on every new connection; if the assistant
    // is still working, it gets the remaining time again.
    if (this.activity.isActive) this.latestActivityPush = this.pushActivity();
  }

  private dropActive(reason: Error): void {
    if (!this.active) return;
    this.active = null;
    this.latestState = null;
    this.latestStateAt = null;
    for (const [id, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(reason);
      this.pending.delete(id);
    }
    this.emit("disconnected");
  }

  private handleAppMessage(message: Record<string, unknown>): void {
    if (message.type === "response" && typeof message.id === "string") {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      if (message.ok === true) {
        pending.resolve(message.result ?? null);
      } else {
        const error = (message.error ?? {}) as { code?: unknown; message?: unknown; candidates?: unknown };
        pending.reject(
          new AppRequestError(
            typeof error.code === "string" ? error.code : "internal",
            typeof error.message === "string" ? error.message : "IPPYTV reported an unknown error.",
            Array.isArray(error.candidates) ? (error.candidates as ChannelCandidate[]) : [],
          ),
        );
      }
      return;
    }
    if (message.type === "event" && message.event === "state" && isAppState(message.data)) {
      this.recordState(message.data);
    }
  }

  private recordState(state: AppState): void {
    this.latestState = state;
    this.latestStateReceivedMs = Date.now();
    this.latestStateAt = new Date(this.latestStateReceivedMs).toISOString();
    this.emit("state", state);
  }

  private heartbeat(): void {
    const active = this.active;
    if (!active) return;
    if (Date.now() - active.lastPongAt > this.options.deadAfterMs) {
      this.log(`App not answering ping: ${active.device.name}. Disconnecting.`);
      active.socket.terminate();
      this.dropActive(new AppNotConnectedError("IPPYTV stopped responding."));
      return;
    }
    try {
      active.socket.ping();
    } catch {
      // The 'close' handler deals with the shutdown.
    }
  }

  private send(socket: WebSocket, message: BridgeToAppMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    socket.send(JSON.stringify(message));
  }
}

function tokenDigest(token: string): Buffer {
  return createHash("sha256").update(token, "utf8").digest();
}

/** A WebSocket text frame as a JSON object, or null. */
export function parseJSON(data: RawData): Record<string, unknown> | null {
  try {
    const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : data.toString();
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
