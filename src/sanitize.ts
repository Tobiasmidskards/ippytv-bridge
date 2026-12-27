/**
 * Last line of defence: no MCP response may contain a network address with a scheme
 * (stream URLs, logo URLs, credentials in a URL), even if the app sends one by
 * mistake. The app already sends only remote ids and names.
 */
const URL_PATTERN = /\b(?:https?|rtmpt?s?|rtsp|rtp|udp|mms|wss?|ftp|srt):\/\/[^\s"'<>]*/gi;
export const REDACTED = "[hidden address]";

export function sanitizeText(value: string): string {
  return value.replace(URL_PATTERN, REDACTED);
}

/** Copies a value and strips addresses from every string. `skipKeys` are skipped (e.g. base64 images). */
export function sanitizeValue<T>(value: T, skipKeys: ReadonlySet<string> = new Set()): T {
  return walk(value, skipKeys) as T;
}

function walk(value: unknown, skipKeys: ReadonlySet<string>): unknown {
  if (typeof value === "string") return sanitizeText(value);
  if (Array.isArray(value)) return value.map((item) => walk(item, skipKeys));
  if (value && typeof value === "object") {
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      output[key] = skipKeys.has(key) && typeof item === "string" ? item : walk(item, skipKeys);
    }
    return output;
  }
  return value;
}
