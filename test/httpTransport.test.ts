import type { Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { AppleTVController } from "../src/appleTV.js";
import { validateMcpHttpConfig } from "../src/config.js";
import { authorizeMcpRequest, mcpUrl, startMcpHttpServer } from "../src/httpServer.js";
import { createMcpServer } from "../src/mcpServer.js";
import { startLink } from "./helpers.js";

const TOKEN = "a".repeat(64);
const HEADERS = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const INITIALIZE = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
};

describe("MCP over HTTP", () => {
  let server: Server | undefined;
  let env: Awaited<ReturnType<typeof startLink>> | undefined;
  afterEach(async () => {
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await env?.close();
  });

  async function start() {
    env = await startLink();
    const started = await startMcpHttpServer({
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
      createServer: () =>
        createMcpServer({ appLink: env!.link, appleTV: new AppleTVController({ target: undefined }), pairing: env!.pairing }),
    });
    server = started.server;
    return `http://127.0.0.1:${started.port}/mcp`;
  }

  it("requires the Bearer token", async () => {
    const url = await start();
    const missing = await fetch(url, { method: "POST", headers: HEADERS, body: JSON.stringify(INITIALIZE) });
    expect(missing.status).toBe(401);
    const wrong = await fetch(url, {
      method: "POST",
      headers: { ...HEADERS, authorization: `Bearer ${"b".repeat(64)}` },
      body: JSON.stringify(INITIALIZE),
    });
    expect(wrong.status).toBe(401);
  });

  it("serves initialize and tools/list with the token", async () => {
    const url = await start();
    const auth = { ...HEADERS, authorization: `Bearer ${TOKEN}` };
    const init = await fetch(url, { method: "POST", headers: auth, body: JSON.stringify(INITIALIZE) });
    expect(init.status).toBe(200);
    expect(((await init.json()) as any).result.serverInfo.name).toBe("ippytv-bridge");

    const list = await fetch(url, {
      method: "POST",
      headers: { ...auth, "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
    });
    expect(list.status).toBe(200);
    const names = ((await list.json()) as any).result.tools.map((tool: { name: string }) => tool.name);
    expect(names).toContain("ippytv_screenshot");
  });

  it("accepts the token inside the one MCP URL, in the path or as a query", async () => {
    const url = await start();
    const viaPath = await fetch(`${url}/${TOKEN}`, { method: "POST", headers: HEADERS, body: JSON.stringify(INITIALIZE) });
    expect(viaPath.status).toBe(200);
    const viaQuery = await fetch(`${url}?token=${TOKEN}`, { method: "POST", headers: HEADERS, body: JSON.stringify(INITIALIZE) });
    expect(viaQuery.status).toBe(200);
    const wrong = await fetch(`${url}/${"b".repeat(64)}`, { method: "POST", headers: HEADERS, body: JSON.stringify(INITIALIZE) });
    expect(wrong.status).toBe(401);
    const foreign = await fetch(`${url}/${TOKEN}`, {
      method: "POST",
      headers: { ...HEADERS, origin: "https://evil.example" },
      body: JSON.stringify(INITIALIZE),
    });
    expect(foreign.status).toBe(403);
  });

  it("builds the one URL and only treats /mcp paths as MCP", () => {
    expect(mcpUrl("127.0.0.1", 8788, TOKEN)).toBe(`http://127.0.0.1:8788/mcp/${TOKEN}`);
    expect(authorizeMcpRequest(`/mcp/${TOKEN}/extra`, undefined, TOKEN).isMcpPath).toBe(false);
    expect(authorizeMcpRequest("/other", `Bearer ${TOKEN}`, TOKEN)).toEqual({ isMcpPath: false, authorized: false });
    expect(authorizeMcpRequest("/mcp/", undefined, TOKEN)).toEqual({ isMcpPath: true, authorized: false });
  });

  it("rejects browser requests from foreign origins", async () => {
    const url = await start();
    const response = await fetch(url, {
      method: "POST",
      headers: { ...HEADERS, authorization: `Bearer ${TOKEN}`, origin: "https://evil.example" },
      body: JSON.stringify(INITIALIZE),
    });
    expect(response.status).toBe(403);
  });

  it("refuses to start without a token, especially on a non-loopback address", () => {
    expect(validateMcpHttpConfig({ mcpHost: "0.0.0.0", mcpToken: undefined })).toContain("Refusing to start");
    expect(validateMcpHttpConfig({ mcpHost: "127.0.0.1", mcpToken: undefined })).toContain("IPPYTV_BRIDGE_MCP_TOKEN");
    expect(validateMcpHttpConfig({ mcpHost: "0.0.0.0", mcpToken: "short" })).toContain("too short");
    expect(validateMcpHttpConfig({ mcpHost: "127.0.0.1", mcpToken: TOKEN })).toBeNull();
  });
});
