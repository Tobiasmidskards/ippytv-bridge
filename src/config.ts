import { homedir, hostname } from "node:os";
import { isIP } from "node:net";
import { join } from "node:path";

export interface BridgeConfig {
  appHost: string;
  appPort: number;
  mcpHost: string;
  mcpPort: number;
  mcpToken: string | undefined;
  appleTV: string | undefined;
  atvremote: string;
  appBundleId: string;
  statePath: string;
  /** Announce the bridge with Bonjour/mDNS (`_ippytv-bridge._tcp`) so the Apple TV finds it on its own. */
  mdns: boolean;
  /** The name the Apple TV shows in its "Forbind til …" ("Connect to …") button. */
  bridgeName: string;
  /** "Show live in browser": `/live/<token>/…` on its own port. */
  liveEnabled: boolean;
  liveHost: string;
  livePort: number;
}

export type Env = Record<string, string | undefined>;

export function defaultStatePath(env: Env = process.env): string {
  const base = env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".config");
  return join(base, "ippytv-bridge", "state.json");
}

function port(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value.trim() === "") return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65_535) {
    throw new Error(`${name} must be a port number between 0 and 65535 (got "${value}").`);
  }
  return parsed;
}

function text(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

/** Accepts English values and, for existing setups, the Danish nej/fra (off) and ja/til (on). */
function flag(value: string | undefined, fallback: boolean): boolean {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return fallback;
  if (["0", "false", "no", "off", "nej", "fra"].includes(normalized)) return false;
  if (["1", "true", "yes", "on", "ja", "til"].includes(normalized)) return true;
  return fallback;
}

/**
 * Deliberately stays "IPPYTV-bro på <host>" (Danish for "IPPYTV bridge on <host>"). The app stores
 * the bridge's Bonjour name and looks it up on every connect, so a new default would break
 * rediscovery for existing installs. The name also appears inside the app's Danish button
 * "Forbind til …". Set IPPYTV_BRIDGE_NAME to choose another name.
 */
export function defaultBridgeName(host: string = hostname()): string {
  const short = host.split(".")[0]?.replace(/[^\p{L}\p{N} _-]/gu, "").trim();
  return short ? `IPPYTV-bro på ${short}`.slice(0, 60) : "IPPYTV-bro";
}

export function loadConfig(env: Env = process.env, overrides: Partial<BridgeConfig> = {}): BridgeConfig {
  const config: BridgeConfig = {
    appHost: text(env.IPPYTV_BRIDGE_APP_HOST) ?? "0.0.0.0",
    appPort: port(env.IPPYTV_BRIDGE_APP_PORT, 8787, "IPPYTV_BRIDGE_APP_PORT"),
    mcpHost: text(env.IPPYTV_BRIDGE_MCP_HOST) ?? "127.0.0.1",
    mcpPort: port(env.IPPYTV_BRIDGE_MCP_PORT, 8788, "IPPYTV_BRIDGE_MCP_PORT"),
    mcpToken: text(env.IPPYTV_BRIDGE_MCP_TOKEN),
    appleTV: text(env.IPPYTV_APPLETV),
    atvremote: text(env.IPPYTV_ATVREMOTE) ?? "atvremote",
    appBundleId: text(env.IPPYTV_APP_BUNDLE_ID) ?? "dk.ippytv",
    statePath: text(env.IPPYTV_BRIDGE_STATE) ?? defaultStatePath(env),
    mdns: flag(env.IPPYTV_BRIDGE_MDNS, true),
    bridgeName: text(env.IPPYTV_BRIDGE_NAME) ?? defaultBridgeName(),
    liveEnabled: flag(env.IPPYTV_BRIDGE_LIVE, true),
    liveHost: text(env.IPPYTV_BRIDGE_LIVE_HOST) ?? "0.0.0.0",
    livePort: port(env.IPPYTV_BRIDGE_LIVE_PORT, 8789, "IPPYTV_BRIDGE_LIVE_PORT"),
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) (config as unknown as Record<string, unknown>)[key] = value;
  }
  return config;
}

export function isLoopbackHost(host: string): boolean {
  const normalized = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (normalized === "localhost" || normalized === "::1") return true;
  if (isIP(normalized) === 4) return normalized.startsWith("127.");
  return normalized === "::ffff:127.0.0.1";
}

export const MIN_MCP_TOKEN_LENGTH = 24;

/**
 * MCP over HTTP always requires a token (which `serve` creates itself if it is
 * not set). Returns an error message if the configuration must not start,
 * otherwise null.
 */
export function validateMcpHttpConfig(config: Pick<BridgeConfig, "mcpHost" | "mcpToken">): string | null {
  const hint = "Unset IPPYTV_BRIDGE_MCP_TOKEN to let the bridge create one, or generate one with `openssl rand -hex 32`.";
  if (!config.mcpToken) {
    return isLoopbackHost(config.mcpHost)
      ? `IPPYTV_BRIDGE_MCP_TOKEN is missing. MCP over HTTP requires a token. ${hint}`
      : `Refusing to start MCP on ${config.mcpHost} without a token: the address is not loopback. ${hint}`;
  }
  if (config.mcpToken.length < MIN_MCP_TOKEN_LENGTH) {
    return `IPPYTV_BRIDGE_MCP_TOKEN is too short (at least ${MIN_MCP_TOKEN_LENGTH} characters). ${hint}`;
  }
  return null;
}
