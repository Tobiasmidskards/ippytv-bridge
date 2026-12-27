import { describe, expect, it } from "vitest";
import { loadConfig, resolveAtvremote } from "../src/config.js";

/** An environment whose PATH has no atvremote and whose home has none either. */
const bare = { PATH: "", HOME: "/nonexistent-ippytv-home" };

describe("loadConfig", () => {
  it("treats Claude Desktop's unexpanded placeholders as not set", () => {
    // Claude Desktop passes `${user_config.…}` literally when an optional field is left empty.
    const config = loadConfig({
      ...bare,
      IPPYTV_APPLETV: "${user_config.apple_tv}",
      IPPYTV_ATVREMOTE: " ${user_config.atvremote} ",
    });
    expect(config.appleTV).toBeUndefined();
    expect(config.atvremote).toBe(resolveAtvremote(bare));
  });

  it("treats empty values as not set", () => {
    const config = loadConfig({ ...bare, IPPYTV_APPLETV: "  ", IPPYTV_ATVREMOTE: "" });
    expect(config.appleTV).toBeUndefined();
    expect(config.atvremote).toBe(resolveAtvremote(bare));
  });

  it("uses values that are set", () => {
    const config = loadConfig({ ...bare, IPPYTV_APPLETV: "192.0.2.10", IPPYTV_ATVREMOTE: "/opt/pyatv/bin/atvremote" });
    expect(config.appleTV).toBe("192.0.2.10");
    expect(config.atvremote).toBe("/opt/pyatv/bin/atvremote");
  });

  it("keeps a value that only contains a placeholder among other text", () => {
    expect(loadConfig({ ...bare, IPPYTV_APPLETV: "tv-${room}" }).appleTV).toBe("tv-${room}");
  });
});

describe("resolveAtvremote", () => {
  const existing = (...paths: string[]) => (path: string) => paths.includes(path);

  it("keeps the bare name when atvremote is on PATH, as before", () => {
    const exists = existing("/usr/bin/atvremote", "/home/u/.local/bin/atvremote");
    expect(resolveAtvremote({ PATH: "/bin:/usr/bin", HOME: "/home/u" }, "linux", exists)).toBe("atvremote");
  });

  it("finds pipx's atvremote in ~/.local/bin outside PATH", () => {
    const exists = existing("/Users/u/.local/bin/atvremote", "/opt/homebrew/bin/atvremote");
    expect(resolveAtvremote({ PATH: "/usr/bin:/bin", HOME: "/Users/u" }, "darwin", exists)).toBe("/Users/u/.local/bin/atvremote");
  });

  it("finds Homebrew's atvremote on Apple silicon and Intel Macs", () => {
    const env = { PATH: "/usr/bin:/bin", HOME: "/Users/u" };
    expect(resolveAtvremote(env, "darwin", existing("/opt/homebrew/bin/atvremote"))).toBe("/opt/homebrew/bin/atvremote");
    expect(resolveAtvremote(env, "darwin", existing("/usr/local/bin/atvremote"))).toBe("/usr/local/bin/atvremote");
  });

  it("looks for atvremote.exe on Windows", () => {
    const env = { PATH: "C:\\Windows\\system32", USERPROFILE: "C:\\Users\\u" };
    expect(resolveAtvremote(env, "win32", existing("C:\\Users\\u\\.local\\bin\\atvremote.exe"))).toBe(
      "C:\\Users\\u\\.local\\bin\\atvremote.exe",
    );
    expect(resolveAtvremote(env, "win32", existing("C:\\Windows\\system32\\atvremote.exe"))).toBe("atvremote");
  });

  it("falls back to the bare name when nothing is found", () => {
    expect(resolveAtvremote({ PATH: "/usr/bin", HOME: "/home/u" }, "linux", () => false)).toBe("atvremote");
  });
});
