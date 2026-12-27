import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { APP_PATH, AppLink, BRIDGE_VERSION, MAX_PAYLOAD_BYTES, parseJSON, type AppLinkOptions, type Logger } from "../appLink.js";
import { AppleTVController } from "../appleTV.js";
import { mcpTokenCandidates, originAllowed, readBody, sendJSON, serveMcpPost } from "../httpServer.js";
import { createMcpServer, type ToolTimeouts } from "../mcpServer.js";
import {
  PROTOCOL_VERSION,
  type BridgeToAppMessage,
  type HostedConnectionError,
  type HostedConnectionResponse,
} from "../protocol.js";
import type { Household, HostedStore } from "./hostedStore.js";
import type { VerificationResult } from "./subscriptionVerifier.js";

export const CONNECTION_PATH = "/v1/connection";
export const ROTATE_PATH = "/v1/connection/rotate";
/** A signed transaction is about 3–6 KB; the body limit leaves room without inviting abuse. */
export const MAX_CONNECTION_BODY_BYTES = 64 * 1024;
/** Close code for `rejected` (same as the self-hosted bridge). */
const REJECT_CLOSE_CODE = 4003;
/** setTimeout cannot wait longer than this; longer waits are rescheduled. */
const MAX_TIMER_MS = 2_147_000_000;

export interface RateLimit {
  windowMs: number;
  max: number;
}

export interface HostedServerOptions {
  host: string;
  port: number;
  /** The public https base the MCP and app addresses are built from (no trailing slash). */
  publicUrl: string;
  store: HostedStore;
  verifier: { verify(signedTransaction: unknown): VerificationResult };
  /** Read the client address from X-Forwarded-For (only behind your own reverse proxy). */
  trustProxy?: boolean;
  log?: Logger;
  now?: () => number;
  linkOptions?: Partial<AppLinkOptions>;
  toolTimeouts?: Partial<ToolTimeouts>;
  /** `/v1/connection*` per client address. */
  connectionRateLimit?: RateLimit;
  /** WebSocket handshakes per client address. */
  appRateLimit?: RateLimit;
  /** A household's app link without a connection is dropped after this long without use. */
  idleLinkMs?: number;
}

export interface HostedServer {
  server: Server;
  port: number;
  /** For tests and status: the household's app link if one exists. */
  linkFor(householdId: string): AppLink | null;
  stop(): Promise<void>;
}

/** A simple fixed-window counter per key. */
class RateLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly limit: RateLimit,
    private readonly now: () => number,
  ) {}

  allow(key: string): boolean {
    const now = this.now();
    const entry = this.hits.get(key);
    if (!entry || now - entry.start >= this.limit.windowMs) {
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    entry.count += 1;
    return entry.count <= this.limit.max;
  }

  sweep(): void {
    const now = this.now();
    for (const [key, entry] of this.hits) if (now - entry.start >= this.limit.windowMs) this.hits.delete(key);
  }
}

interface HouseholdLink {
  link: AppLink;
  lastUsed: number;
  expiryTimer: NodeJS.Timeout | null;
}

function clientAddress(request: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = request.headers["x-forwarded-for"];
    const first = (Array.isArray(forwarded) ? forwarded[0] : forwarded)?.split(",")[0]?.trim();
    if (first) return first;
  }
  return request.socket.remoteAddress ?? "unknown";
}

function sendConnectionJSON(response: ServerResponse, status: number, body: HostedConnectionResponse | { error: HostedConnectionError }): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

/**
 * The hosted bridge (IPPYTV Connect): one process for many households. Each
 * household is one App Store subscription and gets its own app link and its own
 * secret MCP address; nothing is shared between households.
 *
 * Never logs MCP tokens, signed transactions, original transaction ids or full URLs.
 * Only the random internal household id ("h_…") appears in the log.
 */
export async function startHostedServer(options: HostedServerOptions): Promise<HostedServer> {
  const log = options.log ?? (() => {});
  const now = options.now ?? Date.now;
  const store = options.store;
  const publicUrl = options.publicUrl.replace(/\/+$/, "");
  const appUrl = `${publicUrl.replace(/^http/, "ws")}${APP_PATH}`;
  const trustProxy = options.trustProxy ?? false;
  const idleLinkMs = options.idleLinkMs ?? 10 * 60_000;
  const authTimeoutMs = options.linkOptions?.authTimeoutMs ?? 5_000;
  const connectionLimiter = new RateLimiter(options.connectionRateLimit ?? { windowMs: 10 * 60_000, max: 60 }, now);
  const appLimiter = new RateLimiter(options.appRateLimit ?? { windowMs: 10 * 60_000, max: 120 }, now);
  const unconfiguredAppleTV = new AppleTVController({ target: undefined });
  const links = new Map<string, HouseholdLink>();

  function linkFor(household: Household): HouseholdLink {
    let entry = links.get(household.id);
    if (!entry) {
      const link = new AppLink(null, options.linkOptions ?? {}, (message) => log(`[${household.id}] ${message}`));
      entry = { link, lastUsed: now(), expiryTimer: null };
      links.set(household.id, entry);
    }
    entry.lastUsed = now();
    return entry;
  }

  /** Closes the household's app connection when its period ends, unless it was renewed meanwhile. */
  function scheduleExpiry(household: Household, entry: HouseholdLink): void {
    if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
    const delay = Math.max(0, Date.parse(household.activeUntil) - now());
    entry.expiryTimer = setTimeout(() => {
      entry.expiryTimer = null;
      if (!entry.link.isConnected) return;
      if (store.isActive(household)) {
        scheduleExpiry(household, entry);
        return;
      }
      log(`[${household.id}] Subscription period ended; closing the app connection.`);
      entry.link.rejectActive("subscription_inactive", "The IPPYTV Connect subscription has ended.");
    }, Math.min(delay, MAX_TIMER_MS));
    entry.expiryTimer.unref();
  }

  function dropIdleLinks(): void {
    const limit = now() - idleLinkMs;
    for (const [id, entry] of links) {
      if (entry.link.isConnected || entry.link.activity.isActive || entry.lastUsed > limit) continue;
      if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
      void entry.link.stop();
      links.delete(id);
    }
    connectionLimiter.sweep();
    appLimiter.sweep();
    store.purgeExpired();
  }
  const sweepTimer = setInterval(dropIdleLinks, 60_000);
  sweepTimer.unref();

  async function handleConnection(request: IncomingMessage, response: ServerResponse, rotate: boolean): Promise<void> {
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendConnectionJSON(response, 405, { error: "bad_request" });
      return;
    }
    if (!connectionLimiter.allow(clientAddress(request, trustProxy))) {
      sendConnectionJSON(response, 429, { error: "rate_limited" });
      return;
    }
    let body: unknown;
    try {
      body = await readBody(request, MAX_CONNECTION_BODY_BYTES);
    } catch (error) {
      const tooLarge = error instanceof Error && error.message === "too_large";
      sendConnectionJSON(response, tooLarge ? 413 : 400, { error: tooLarge ? "too_large" : "bad_request" });
      return;
    }
    const signedTransaction = (body as { signedTransaction?: unknown } | null)?.signedTransaction;
    if (typeof signedTransaction !== "string" || !signedTransaction) {
      sendConnectionJSON(response, 400, { error: "bad_request" });
      return;
    }
    const verified = options.verifier.verify(signedTransaction);
    if (!verified.ok) {
      log(`Connection request refused (${verified.reason}).`);
      sendConnectionJSON(response, 403, { error: "subscription_inactive" });
      return;
    }
    const { environment, originalTransactionId, expiresDate } = verified.subscription;
    let household = store.upsert(environment, originalTransactionId, expiresDate);
    if (rotate) {
      household = store.rotateToken(household);
      log(`[${household.id}] New MCP address issued; the old one no longer works.`);
    }
    sendConnectionJSON(response, 200, {
      mcpUrl: `${publicUrl}/mcp/${encodeURIComponent(household.mcpToken)}`,
      appUrl,
      activeUntil: household.activeUntil,
    });
  }

  async function handleMcp(request: IncomingMessage, response: ServerResponse, candidates: string[]): Promise<void> {
    if (!originAllowed(request.headers.origin)) {
      sendJSON(response, 403, "Origin not allowed");
      return;
    }
    let household: Household | null = null;
    for (const candidate of candidates) {
      household = store.findByToken(candidate);
      if (household) break;
    }
    if (!household) {
      response.setHeader("www-authenticate", 'Bearer realm="ippytv-connect"');
      sendJSON(response, 401, "Unknown or replaced address. Copy the current connector address from IPPYTV.");
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJSON(response, 405, "Only POST is supported (stateless MCP)");
      return;
    }
    const found = household;
    const entry = linkFor(found);
    await serveMcpPost(
      request,
      response,
      () =>
        createMcpServer({
          appLink: entry.link,
          appleTV: unconfiguredAppleTV,
          hosted: { activeUntil: () => found.activeUntil, isActive: () => store.isActive(found) },
          timeouts: options.toolTimeouts,
        }),
      (message) => log(`[${found.id}] ${message}`),
    );
  }

  const server = createServer((request, response) => {
    let path = "/";
    try {
      path = new URL(request.url ?? "/", "http://bridge.invalid").pathname.replace(/\/+$/, "") || "/";
    } catch {
      // Invalid address: 404 below.
    }
    if (path === CONNECTION_PATH || path === ROTATE_PATH) {
      void handleConnection(request, response, path === ROTATE_PATH);
      return;
    }
    if (path === "/health") {
      response.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      response.end("ok\n");
      return;
    }
    let mcp: { isMcpPath: boolean; candidates: string[] } = { isMcpPath: false, candidates: [] };
    try {
      mcp = mcpTokenCandidates(request.url, request.headers.authorization);
    } catch {
      // Invalid address: 404 below.
    }
    if (mcp.isMcpPath) {
      void handleMcp(request, response, mcp.candidates);
      return;
    }
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found\n");
  });

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_PAYLOAD_BYTES });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    let path = "/";
    try {
      path = new URL(request.url ?? "/", "http://bridge.invalid").pathname;
    } catch {
      // 404 below.
    }
    if (path !== APP_PATH) {
      socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    if (!appLimiter.allow(clientAddress(request, trustProxy))) {
      socket.end("HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => handleAppSocket(ws));
  });

  function send(socket: WebSocket, message: BridgeToAppMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }

  function reject(socket: WebSocket, reason: "protocol" | "subscription_inactive"): void {
    send(socket, { type: "rejected", reason });
    socket.close(REJECT_CLOSE_CODE, reason);
    setTimeout(() => socket.terminate(), 1_000).unref();
  }

  function handleAppSocket(socket: WebSocket): void {
    socket.on("error", () => {});
    const authTimer = setTimeout(() => {
      socket.close(4001, "auth_timeout");
      setTimeout(() => socket.terminate(), 1_000).unref();
    }, authTimeoutMs);
    const onClose = () => clearTimeout(authTimer);
    socket.once("close", onClose);
    const onFirstMessage = (data: RawData, isBinary: boolean) => {
      socket.off("message", onFirstMessage);
      socket.off("close", onClose);
      clearTimeout(authTimer);
      const message = isBinary ? null : parseJSON(data);
      if (!message || message.type !== "hosted_hello" || message.protocol !== PROTOCOL_VERSION) {
        reject(socket, "protocol");
        return;
      }
      const verified = options.verifier.verify(message.signedTransaction);
      if (!verified.ok) {
        log(`App connection refused (${verified.reason}).`);
        reject(socket, "subscription_inactive");
        return;
      }
      const { environment, originalTransactionId, expiresDate } = verified.subscription;
      const household = store.upsert(environment, originalTransactionId, expiresDate);
      const entry = linkFor(household);
      const deviceName = typeof message.deviceName === "string" ? message.deviceName.slice(0, 80) : "Apple TV";
      const platform = typeof message.platform === "string" ? message.platform.slice(0, 20) : undefined;
      const appVersion = typeof message.appVersion === "string" ? message.appVersion.slice(0, 40) : null;
      send(socket, { type: "welcome", deviceId: household.id, bridgeVersion: BRIDGE_VERSION, activeUntil: household.activeUntil });
      entry.link.attach(
        socket,
        {
          id: household.id,
          name: deviceName,
          ...(platform ? { platform } : {}),
          tokenSha256: "",
          pairedAt: household.createdAt,
          lastSeenAt: household.lastSeenAt,
        },
        appVersion,
      );
      scheduleExpiry(household, entry);
    };
    socket.on("message", onFirstMessage);
  }

  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(options.port, options.host, () => {
      server.off("error", rejectListen);
      resolve();
    });
  });

  return {
    server,
    port: (server.address() as AddressInfo).port,
    linkFor: (householdId) => links.get(householdId)?.link ?? null,
    async stop() {
      clearInterval(sweepTimer);
      for (const entry of links.values()) {
        if (entry.expiryTimer) clearTimeout(entry.expiryTimer);
        await entry.link.stop();
      }
      links.clear();
      for (const client of wss.clients) client.terminate();
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
