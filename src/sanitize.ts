/**
 * Last line of defence: no MCP response may contain a network address with a scheme
 * (stream URLs, logo URLs, credentials in a URL), even if the app sends one by
 * mistake. The app already sends only remote ids and names.
 */
const URL_PATTERN = /(?:https?|rtmp[est]{0,2}|rtsps?|s?rtp|udp|mms[htu]?|wss?|s?ftps?|srt):\/\/[^\s"'<>]*/gi;
/** Any address with a scheme (file:///…, smb://…), for text a person reads. */
const ANY_SCHEME_ADDRESS_PATTERN = /[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]*/gi;
/** Line breaks, tabs and other separators; each run becomes one space. */
const WHITESPACE_RUN = /\s+/gu;
/** A web address without a scheme; a trailing full stop or comma stays in the sentence. */
const BARE_WEB_ADDRESS_PATTERN = /www\.[^\s"'<>]*[^\s"'<>.,;:!?)\]]/gi;
/** Control and invisible formatting characters (zero-width spaces, bidi overrides). */
const INVISIBLE_CHARACTER = /^[\p{Cc}\p{Cf}]$/u;
const ZERO_WIDTH_JOINER = "\u200D";
export const REDACTED = "[hidden address]";

export function sanitizeText(value: string): string {
  return value.replace(URL_PATTERN, REDACTED);
}

/**
 * Text a person reads on the TV (`show_message`). Line breaks and tabs become a
 * space first, so "DR1\nviser" keeps two words. Then invisible characters go,
 * so they cannot split an address past the filter ("https:" + U+200B + "//…")
 * that the app would then show whole after dropping them. Like the app, it keeps
 * the zero-width joiner inside emoji and scripts that need it, but never next to
 * an ASCII character, where it only hides things. Addresses with any scheme go,
 * not only streaming ones (a private file:/// path on the shared TV), and so do
 * bare "www." addresses.
 */
export function sanitizeDisplayText(value: string): string {
  const characters = Array.from(value.replace(WHITESPACE_RUN, " "));
  const visible = characters
    .filter((character, index) => {
      if (character === ZERO_WIDTH_JOINER) {
        return !isAscii(characters[index - 1]) && !isAscii(characters[index + 1]);
      }
      return !INVISIBLE_CHARACTER.test(character);
    })
    .join("")
    // A dropped character between two spaces must not leave a double one.
    .replace(/ {2,}/g, " ");
  return visible.replace(ANY_SCHEME_ADDRESS_PATTERN, REDACTED).replace(BARE_WEB_ADDRESS_PATTERN, REDACTED);
}

function isAscii(character: string | undefined): boolean {
  return character === undefined || character.charCodeAt(0) < 0x80;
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
