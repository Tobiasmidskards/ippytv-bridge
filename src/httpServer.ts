import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isLoopbackHost } from "./config.js";
import type { Logger } from "./appLink.js";

export const MCP_PATH = "/mcp";
const MAX_BODY_BYTES = 1024 * 1024;

export interface McpHttpOptions {
  host: string;
  port: number;
  token: string;
  createServer: () => McpServer;
  log?: Logger;
}

function digest(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}

export function bearerMatches(header: string | undefined, token: string): boolean {
  const match = /^Bearer\s+(.+)$/i.exec(header ?? "");
  if (!match?.[1]) return false;
  return tokenMatches(match[1].trim(), token);
}

function tokenMatches(candidate: string, token: string): boolean {
  return candidate.length > 0 && timingSafeEqual(digest(candidate), digest(token));
}

/**
 * The MCP URL can carry the token itself, so the MCP client needs only one URL:
 * `/mcp/<token>` or `/mcp?token=<token>`. The Bearer header still works.
 * `isMcpPath` is false for every other path.
 */
export function authorizeMcpRequest(
  rawUrl: string | undefined,
  authorization: string | undefined,
  token: string,
): { isMcpPath: boolean; authorized: boolean } {
  const url = new URL(rawUrl ?? "/", "http://bridge.invalid");
  const path = url.pathname.replace(/\/+$/, "");
  let pathToken: string | null = null;
  if (path === MCP_PATH) {
    pathToken = null;
  } else if (path.startsWith(`${MCP_PATH}/`) && !path.slice(MCP_PATH.length + 1).includes("/")) {
    pathToken = decodeURIComponent(path.slice(MCP_PATH.length + 1));
  } else {
    return { isMcpPath: false, authorized: false };
  }
  const queryToken = url.searchParams.get("token");
  const authorized =
    bearerMatches(authorization, token) ||
    (pathToken !== null && tokenMatches(pathToken, token)) ||
    (queryToken !== null && tokenMatches(queryToken, token));
  return { isMcpPath: true, authorized };
}

/** The one URL to add to your MCP client. */
export function mcpUrl(host: string, port: number, token: string): string {
  const shownHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  return `http://${shownHost}:${port}${MCP_PATH}/${encodeURIComponent(token)}`;
}

/** Browsers send Origin. Only local pages may call; MCP clients normally send no Origin. */
export function originAllowed(origin: string | undefined): boolean {
  if (!origin) return true;
  try {
    return isLoopbackHost(new URL(origin).hostname);
  } catch {
    return false;
  }
}

export function sendJSON(response: ServerResponse, status: number, message: string, code = -32000): void {
  if (response.headersSent) return;
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify({ jsonrpc: "2.0", error: { code, message }, id: null }));
}

/** Reads a JSON body; throws `too_large` past the limit and a SyntaxError for invalid JSON. */
export async function readBody(request: IncomingMessage, limit = MAX_BODY_BYTES): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > limit) throw new Error("too_large");
    chunks.push(buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * Answers one authorized MCP POST statelessly: its own server/transport instance per
 * request. Shared by the self-hosted and the hosted bridge.
 */
export async function serveMcpPost(
  request: IncomingMessage,
  response: ServerResponse,
  createMcp: () => McpServer,
  log: Logger,
): Promise<void> {
  let body: unknown;
  try {
    body = await readBody(request);
  } catch (error) {
    const tooLarge = error instanceof Error && error.message === "too_large";
    sendJSON(response, tooLarge ? 413 : 400, tooLarge ? "Request too large" : "Invalid JSON", -32700);
    return;
  }

  const mcp = createMcp();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  response.on("close", () => {
    void transport.close();
    void mcp.close();
  });
  try {
    await mcp.connect(transport);
    await transport.handleRequest(request, response, body);
  } catch (error) {
    log(`MCP error: ${error instanceof Error ? error.message : String(error)}`);
    sendJSON(response, 500, "Internal error", -32603);
  }
}

/**
 * The token candidates an MCP request carries: the path `/mcp/<token>`, the query
 * `?token=` and the Bearer header. `isMcpPath` is false for every other path.
 */
export function mcpTokenCandidates(
  rawUrl: string | undefined,
  authorization: string | undefined,
): { isMcpPath: boolean; candidates: string[] } {
  const url = new URL(rawUrl ?? "/", "http://bridge.invalid");
  const path = url.pathname.replace(/\/+$/, "");
  const candidates: string[] = [];
  if (path !== MCP_PATH) {
    if (!path.startsWith(`${MCP_PATH}/`) || path.slice(MCP_PATH.length + 1).includes("/")) {
      return { isMcpPath: false, candidates };
    }
    candidates.push(decodeURIComponent(path.slice(MCP_PATH.length + 1)));
  }
  const queryToken = url.searchParams.get("token");
  if (queryToken) candidates.push(queryToken);
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization ?? "")?.[1]?.trim();
  if (bearer) candidates.push(bearer);
  return { isMcpPath: true, candidates: candidates.filter((candidate) => candidate.length > 0) };
}

/**
 * MCP Streamable HTTP in stateless form: every POST gets its own
 * server/transport instance, while the app connection and the Apple TV control are shared.
 */
export async function startMcpHttpServer(options: McpHttpOptions): Promise<{ server: Server; port: number }> {
  const log = options.log ?? (() => {});
  const server = createServer(async (request, response) => {
    let auth: { isMcpPath: boolean; authorized: boolean };
    try {
      auth = authorizeMcpRequest(request.url, request.headers.authorization, options.token);
    } catch {
      auth = { isMcpPath: false, authorized: false };
    }
    if (!auth.isMcpPath) {
      sendJSON(response, 404, "Not found");
      return;
    }
    if (!originAllowed(request.headers.origin)) {
      sendJSON(response, 403, "Origin not allowed");
      return;
    }
    if (!auth.authorized) {
      response.setHeader("www-authenticate", 'Bearer realm="ippytv-bridge"');
      sendJSON(response, 401, "Missing or wrong token (use the URL from `ippytv-bridge mcp-url`)");
      return;
    }
    if (request.method !== "POST") {
      response.setHeader("allow", "POST");
      sendJSON(response, 405, "Only POST is supported (stateless MCP)");
      return;
    }

    await serveMcpPost(request, response, options.createServer, log);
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
