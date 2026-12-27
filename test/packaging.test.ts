import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { AppleTVController } from "../src/appleTV.js";
import { BRIDGE_VERSION } from "../src/appLink.js";
import { createMcpServer } from "../src/mcpServer.js";
import { startLink } from "./helpers.js";

// The Claude Desktop extension (manifest.json, packed by `npm run pack:mcpb`) and the MCP
// Registry entry (server.json, published as dk.hrmis/ippytv-bridge).
const root = join(import.meta.dirname, "..");
const readJson = (file: string) => JSON.parse(readFileSync(join(root, file), "utf8"));
const pkg = readJson("package.json");
const manifest = readJson("manifest.json");
const server = readJson("server.json");

describe("MCPB extension and MCP Registry entry", () => {
  it("use one version everywhere", () => {
    expect(manifest.version).toBe(pkg.version);
    expect(server.version).toBe(pkg.version);
    expect(BRIDGE_VERSION).toBe(pkg.version);
  });

  it("describe the Registry package as the release's .mcpb over stdio", () => {
    expect(server.name).toBe("dk.hrmis/ippytv-bridge");
    expect(server.description.length).toBeGreaterThan(0);
    expect(server.description.length).toBeLessThanOrEqual(100);
    expect(server.repository).toEqual({ url: "https://github.com/Tobiasmidskards/ippytv-bridge", source: "github" });
    expect(server.packages).toHaveLength(1);
    const [entry] = server.packages;
    expect(entry.registryType).toBe("mcpb");
    expect(entry.identifier).toBe(
      `https://github.com/Tobiasmidskards/ippytv-bridge/releases/download/v${pkg.version}/ippytv-bridge.mcpb`,
    );
    expect(entry.fileSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(entry.transport).toEqual({ type: "stdio" });
  });

  it("start the bridge over stdio with only the two optional settings", () => {
    expect(manifest.name).toBe(pkg.name);
    expect(manifest.server.entry_point).toBe("dist/cli.js");
    expect(manifest.server.mcp_config.command).toBe("node");
    expect(manifest.server.mcp_config.args).toEqual(["${__dirname}/dist/cli.js", "stdio"]);
    expect(manifest.server.mcp_config.env).toEqual({
      IPPYTV_APPLETV: "${user_config.apple_tv}",
      IPPYTV_ATVREMOTE: "${user_config.atvremote}",
    });
    expect(Object.keys(manifest.user_config).sort()).toEqual(["apple_tv", "atvremote"]);
    for (const field of Object.values<Record<string, unknown>>(manifest.user_config)) {
      expect(field.required).toBe(false);
      expect(field.title).toBeTruthy();
      expect(field.description).toBeTruthy();
    }
  });

  it("lists exactly the tools the bridge registers", async () => {
    const env = await startLink();
    try {
      const client = new Client({ name: "t", version: "1" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      const mcp = createMcpServer({ appLink: env.link, appleTV: new AppleTVController({ target: undefined }), pairing: env.pairing });
      await Promise.all([mcp.connect(b), client.connect(a)]);
      const { tools } = await client.listTools();
      const listed = manifest.tools.map((tool: { name: string }) => tool.name).sort();
      expect(listed).toEqual(tools.map((tool) => tool.name).sort());
      await client.close();
    } finally {
      await env.close();
    }
  });

  it("links the README to the stable download of the latest release", () => {
    const readme = readFileSync(join(root, "README.md"), "utf8");
    expect(readme).toContain("https://github.com/Tobiasmidskards/ippytv-bridge/releases/latest/download/ippytv-bridge.mcpb");
  });

  // The app's logo is the source of truth. Resources/ exists only in the IPPYTV repository,
  // not in the public ippytv-bridge mirror of bridge/.
  const appIcon = join(root, "..", "Resources", "Assets.xcassets", "AppIcon.appiconset", "AppIcon-mac-512.png");
  it.skipIf(!existsSync(appIcon))("uses the unchanged app icon", () => {
    expect(readFileSync(join(root, "icon.png")).equals(readFileSync(appIcon))).toBe(true);
  });
});
