#!/usr/bin/env node
import { networkInterfaces } from "node:os";
import { parseArgs } from "node:util";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { AppLink, BRIDGE_VERSION } from "./appLink.js";
import { AppleTVController } from "./appleTV.js";
import { loadConfig, loadHostedConfig, validateMcpHttpConfig, type BridgeConfig } from "./config.js";
import { DeviceStore } from "./deviceStore.js";
import { announceBridge, type MdnsPublisher } from "./discovery.js";
import { mcpUrl, startMcpHttpServer, MCP_PATH } from "./httpServer.js";
import { LiveShareService, liveUrls, startLiveViewerServer } from "./liveShare.js";
import { createMcpServer } from "./mcpServer.js";
import { PairingService } from "./pairing.js";
import { HostedStore } from "./hosted/hostedStore.js";
import { startHostedServer } from "./hosted/hostedServer.js";
import { SubscriptionVerifier } from "./hosted/subscriptionVerifier.js";

const USAGE = `ippytv-bridge ${BRIDGE_VERSION}

Usage:
  ippytv-bridge serve     App connection + MCP over HTTP (creates an MCP token on first run)
  ippytv-bridge mcp-url   Print the one URL to add to your MCP client
  ippytv-bridge live-url [--rotate]  Print the URLs for "Show live in browser" (--rotate: new token, the old one stops working)
  ippytv-bridge stdio     App connection + MCP over stdio (for an MCP client that starts the process)
  ippytv-bridge approve <code>  Approve the Apple TV that shows the code
  ippytv-bridge pair      Print a 6-digit one-time code for manual pairing (valid for 10 minutes)
  ippytv-bridge devices   List paired devices and Apple TVs waiting for approval
  ippytv-bridge revoke <id>  Remove a paired device
  ippytv-bridge hosted    Hosted mode for many households with an IPPYTV Connect subscription (see "Hosted mode" in README.md)

Flags (override environment variables):
  --app-host, --app-port, --mcp-host, --mcp-port, --live-host, --live-port, --state <file>, --apple-tv <ip|id>

See README.md for environment variables and setup.`;

// All logging goes to stderr so stdout stays clean for MCP over stdio.
const log = (message: string) => process.stderr.write(`[ippytv-bridge] ${message}\n`);

/** The address a client on the network can use when MCP listens on all addresses. */
function reachableHost(host: string): string {
  if (host !== "0.0.0.0" && host !== "::" && host !== "") return host;
  for (const addresses of Object.values(networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === "IPv4" && !address.internal) return address.address;
    }
  }
  return "127.0.0.1";
}

function startAnnouncement(config: BridgeConfig, port: number): MdnsPublisher | null {
  if (!config.mdns) {
    log("mDNS announcement is off (IPPYTV_BRIDGE_MDNS).");
    return null;
  }
  return announceBridge({ name: config.bridgeName, port, log });
}

/**
 * "Show live in browser": the segment window and the viewer port. Turn it off with
 * IPPYTV_BRIDGE_LIVE=off; the app is then never told about viewers and sends nothing.
 */
async function startLiveShare(config: BridgeConfig, services: ReturnType<typeof buildServices>) {
  if (!config.liveEnabled) {
    log("Live in browser is off (IPPYTV_BRIDGE_LIVE).");
    return null;
  }
  services.store.ensureLiveToken();
  const service = new LiveShareService(services.appLink, {}, log);
  const { server, port } = await startLiveViewerServer({
    host: config.liveHost,
    port: config.livePort,
    token: () => services.store.liveToken(),
    service,
  });
  // The token is never logged; `ippytv-bridge live-url` prints the URLs.
  log(`Live in browser on http://${config.liveHost}:${port}/live/… (URLs: ippytv-bridge live-url)`);
  return {
    async stop() {
      service.dispose();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(`Invalid port number: ${value}`);
  return port;
}

function buildServices(config: BridgeConfig) {
  const store = new DeviceStore(config.statePath);
  const pairing = new PairingService(store);
  const appLink = new AppLink(pairing, {}, log);
  const appleTV = new AppleTVController({
    target: config.appleTV,
    executable: config.atvremote,
    bundleId: config.appBundleId,
  });
  return { store, pairing, appLink, appleTV };
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "app-host": { type: "string" },
      "app-port": { type: "string" },
      "mcp-host": { type: "string" },
      "mcp-port": { type: "string" },
      state: { type: "string" },
      "apple-tv": { type: "string" },
      "live-host": { type: "string" },
      "live-port": { type: "string" },
      rotate: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const command = positionals[0];
  if (values.help || !command || command === "help") {
    process.stdout.write(`${USAGE}\n`);
    return command || values.help ? 0 : 1;
  }

  if (command === "hosted") return runHosted();

  const config = loadConfig(process.env, {
    appHost: values["app-host"],
    appPort: parsePort(values["app-port"]),
    mcpHost: values["mcp-host"],
    mcpPort: parsePort(values["mcp-port"]),
    statePath: values.state,
    appleTV: values["apple-tv"],
    liveHost: values["live-host"],
    livePort: parsePort(values["live-port"]),
  });
  const services = buildServices(config);

  switch (command) {
    case "pair": {
      const { code, expiresAt } = services.pairing.createCode();
      process.stdout.write(
        `Pairing code: ${code}\nValid until ${new Date(expiresAt).toLocaleString()} (10 minutes, single use).\n` +
          `Enter it on the Apple TV with the bridge's address under Profiler → Administrer profiler → Fjernstyring ` +
          `(Profiles → Manage profiles → Remote control).\n`,
      );
      return 0;
    }
    case "mcp-url": {
      const token = config.mcpToken ?? services.store.ensureMcpToken();
      const problem = validateMcpHttpConfig({ mcpHost: config.mcpHost, mcpToken: token });
      if (problem) {
        process.stderr.write(`${problem}\n`);
        return 1;
      }
      process.stdout.write(`${mcpUrl(reachableHost(config.mcpHost), config.mcpPort, token)}\n`);
      return 0;
    }
    case "live-url": {
      if (!config.liveEnabled) {
        process.stderr.write("Live in browser is off (IPPYTV_BRIDGE_LIVE=off).\n");
        return 1;
      }
      const token = values.rotate ? services.store.rotateLiveToken() : services.store.ensureLiveToken();
      const urls = liveUrls(reachableHost(config.liveHost), config.livePort, token);
      process.stdout.write(
        `${values.rotate ? "New token: the old URL no longer works.\n" : ""}` +
          `Playlist (a browser, VLC, Home Assistant's Generic Camera, a dashboard): ${urls.playlist}\n` +
          `Status (JSON):                                                           ${urls.status}\n` +
          `Share these URLs only with people on your own network, and do not port-forward the port. ` +
          `See "Live in browser" in README.md.\n`,
      );
      return 0;
    }
    case "approve": {
      const code = positionals[1];
      if (!code) {
        process.stderr.write("Give the code shown on the Apple TV: ippytv-bridge approve <code>.\n");
        return 1;
      }
      const result = services.pairing.approve(code);
      if (!result.ok) {
        process.stderr.write(
          result.reason === "rate_limited"
            ? "Too many wrong codes in the last hour. Try again later.\n"
            : "The code does not match any waiting Apple TV (or it has expired).\n",
        );
        return 1;
      }
      process.stdout.write(`${result.deviceName} is approved. It connects on its own in a moment while the bridge is running.\n`);
      return 0;
    }
    case "devices": {
      const devices = services.store.devices();
      for (const pending of services.pairing.pendingApprovals()) {
        process.stdout.write(
          `Waiting for approval: ${pending.deviceName} (until ${new Date(pending.expiresAt).toLocaleString()}). Approve with \`ippytv-bridge approve <code>\`.\n`,
        );
      }
      if (devices.length === 0) {
        process.stdout.write("No paired devices.\n");
        return 0;
      }
      for (const device of devices) {
        process.stdout.write(
          `${device.id}  ${device.name}${device.platform ? ` (${device.platform})` : ""}  paired ${device.pairedAt}  last seen ${
            device.lastSeenAt ?? "never"
          }\n`,
        );
      }
      return 0;
    }
    case "revoke": {
      const id = positionals[1];
      if (!id) {
        process.stderr.write("Give the device id: ippytv-bridge revoke <id> (see `ippytv-bridge devices`).\n");
        return 1;
      }
      if (!services.store.revoke(id)) {
        process.stderr.write(`No device with id ${id}.\n`);
        return 1;
      }
      process.stdout.write(`Device ${id} is removed. It can no longer connect.\n`);
      return 0;
    }
    case "serve": {
      const token = config.mcpToken ?? services.store.ensureMcpToken();
      const problem = validateMcpHttpConfig({ mcpHost: config.mcpHost, mcpToken: token });
      if (problem) {
        process.stderr.write(`${problem}\n`);
        return 1;
      }
      const appPort = await services.appLink.start(config.appHost, config.appPort);
      log(`Waiting for IPPYTV on ws://${config.appHost}:${appPort}/app`);
      const announcement = startAnnouncement(config, appPort);
      const live = await startLiveShare(config, services);
      const { port } = await startMcpHttpServer({
        host: config.mcpHost,
        port: config.mcpPort,
        token,
        createServer: () => createMcpServer(services),
        log,
      });
      // The token is never logged; `ippytv-bridge mcp-url` prints the full URL.
      log(`MCP over HTTP on http://${config.mcpHost}:${port}${MCP_PATH}/… (full URL: ippytv-bridge mcp-url)`);
      log(services.appleTV.isConfigured ? `Apple TV: ${config.appleTV}` : "No Apple TV configured (IPPYTV_APPLETV).");
      await waitForSignal();
      await announcement?.stop();
      await live?.stop();
      await services.appLink.stop();
      return 0;
    }
    case "stdio": {
      const appPort = await services.appLink.start(config.appHost, config.appPort);
      log(`Waiting for IPPYTV on ws://${config.appHost}:${appPort}/app`);
      const announcement = startAnnouncement(config, appPort);
      const live = await startLiveShare(config, services);
      const server = createMcpServer(services);
      const transport = new StdioServerTransport();
      const closed = new Promise<void>((resolve) => {
        transport.onclose = () => resolve();
        process.stdin.on("end", () => resolve());
      });
      await server.connect(transport);
      await Promise.race([closed, waitForSignal()]);
      await announcement?.stop();
      await live?.stop();
      await services.appLink.stop();
      return 0;
    }
    default:
      process.stderr.write(`Unknown command: ${command}\n\n${USAGE}\n`);
      return 1;
  }
}

/** `ippytv-bridge hosted`: configured only through IPPYTV_HOSTED_* environment variables. */
async function runHosted(): Promise<number> {
  let config: ReturnType<typeof loadHostedConfig>;
  try {
    config = loadHostedConfig(process.env);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
  const store = new HostedStore(config.statePath);
  const verifier = new SubscriptionVerifier({
    bundleId: config.bundleId,
    appAppleId: config.appAppleId,
    environments: config.environments,
    productIds: config.productIds,
  });
  const hosted = await startHostedServer({
    host: config.host,
    port: config.port,
    publicUrl: config.publicUrl,
    store,
    verifier,
    trustProxy: config.trustProxy,
    log,
  });
  // Neither the public URL with a token nor any household detail is logged.
  log(
    `Hosted mode on http://${config.host}:${hosted.port} (${store.size} households; environments: ${config.environments.join(", ")}). ` +
      "Put an https reverse proxy on port 443 in front of it.",
  );
  await waitForSignal();
  await hosted.stop();
  return 0;
}

function waitForSignal(): Promise<void> {
  return new Promise((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    log(error instanceof Error ? error.message : String(error));
    process.exit(1);
  },
);
