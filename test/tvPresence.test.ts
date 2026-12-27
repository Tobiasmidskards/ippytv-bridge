import { describe, expect, it } from "vitest";
import type { AppForeground, AppState } from "../src/protocol.js";
import { describeTvPresence, type TvPresenceInput } from "../src/tvPresence.js";
import { CHANNELS, stateFor } from "./helpers.js";

const connected = (state: AppState | null, foreground?: AppForeground): TvPresenceInput => ({
  appConnected: true,
  state,
  ...(foreground ? { foreground } : {}),
  appleTVConfigured: true,
  powerState: null,
});

const away = (powerState: TvPresenceInput["powerState"], appleTVConfigured = true): TvPresenceInput => ({
  appConnected: false,
  state: null,
  appleTVConfigured,
  powerState,
});

describe("describeTvPresence", () => {
  it("only says the channel is on the TV when it plays full screen with the app in front", () => {
    const tv = describeTvPresence(connected(stateFor(CHANNELS[0]!, "playing")));
    expect(tv).toEqual({ onScreen: true, showing: "channel", message: "DR1 is on the TV with picture." });
  });

  it("calls a playing app under the screen saver or user picker covered", () => {
    const tv = describeTvPresence(connected(stateFor(CHANNELS[0]!, "playing", "inactive")));
    expect(tv.onScreen).toBe(false);
    expect(tv.showing).toBe("covered");
    expect(tv.message).toContain("screen saver");
    expect(tv.message).toContain("user picker");
    expect(tv.message).not.toContain("DR1");
  });

  it("calls an app on its way to the background not in front", () => {
    expect(describeTvPresence(connected(stateFor(CHANNELS[0]!, "playing", "background")))).toMatchObject({
      onScreen: false,
      showing: "not_in_front",
    });
  });

  it("tells a sleeping Apple TV from one that shows something else", () => {
    expect(describeTvPresence(away("off"))).toMatchObject({ onScreen: false, showing: "apple_tv_off" });
    const awake = describeTvPresence(away("on"));
    expect(awake).toMatchObject({ onScreen: false, showing: "not_in_front" });
    expect(awake.message).toContain("home screen");
    expect(describeTvPresence(away("unknown"))).toMatchObject({ onScreen: null, showing: "unknown" });
    expect(describeTvPresence(away(null, false)).message).toContain("IPPYTV_APPLETV");
  });

  it("is honest that an older app cannot tell", () => {
    const tv = describeTvPresence(connected(stateFor(CHANNELS[0]!, "playing", null)));
    expect(tv).toMatchObject({ onScreen: null, showing: "unknown" });
    expect(tv.message).toContain("Update the app");
  });

  it("describes IPPYTV in front without a playing channel", () => {
    const starting = describeTvPresence(connected(stateFor(CHANNELS[0]!, "connecting")));
    expect(starting).toMatchObject({ onScreen: true, showing: "ippytv" });
    expect(starting.message).toContain("starting DR1");
    expect(describeTvPresence(connected(stateFor(CHANNELS[0]!, "paused"))).message).toContain("paused");
    expect(describeTvPresence(connected(stateFor(CHANNELS[0]!, "failed"))).message).toContain("could not be played");
    const picker = { ...stateFor(null, "idle"), screen: "profiles" as const };
    expect(describeTvPresence(connected(picker)).message).toContain("profile picker");
    expect(describeTvPresence(connected(stateFor(null, "idle"))).message).toContain("channel list");
  });

  it("lets a screenshot's own foreground override the cached state", () => {
    const tv = describeTvPresence(connected(stateFor(CHANNELS[0]!, "playing", "active"), "inactive"));
    expect(tv.showing).toBe("covered");
    expect(describeTvPresence(connected(null, "active"))).toMatchObject({ onScreen: true, showing: "ippytv" });
  });
});
