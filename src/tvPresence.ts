import type { PowerState } from "./appleTV.js";
import type { AppForeground, AppScreen, AppState } from "./protocol.js";

/**
 * What the TV shows, as seen from the bridge. Only `channel` means that a
 * channel is on the TV with picture; `ippytv` is IPPYTV in front on another screen.
 */
export type TvShowing = "channel" | "ippytv" | "covered" | "not_in_front" | "apple_tv_off" | "unknown";

export interface TvPresence {
  /** true: IPPYTV is in front on the TV. false: something else is. null: cannot be determined. */
  onScreen: boolean | null;
  showing: TvShowing;
  /** A sentence the assistant can relay to the user. */
  message: string;
}

export interface TvPresenceInput {
  /** The app is connected and has answered (a dead connection is already dropped). */
  appConnected: boolean;
  state: AppState | null;
  /** Overrides `state.foreground`, e.g. from a screenshot. */
  foreground?: AppForeground;
  appleTVConfigured: boolean;
  /** Only looked up when the app is not connected. */
  powerState: PowerState | null;
}

export const NOT_IN_FRONT_MESSAGE =
  "IPPYTV is not in front on the Apple TV: it shows the home screen, another app or tvOS' user picker (or Remote control is off in IPPYTV).";

export const COVERED_MESSAGE =
  "IPPYTV is running, but the Apple TV shows something on top of the app (for example the screen saver, tvOS' user picker or Control Center).";

export const OLD_APP_MESSAGE =
  "This version of IPPYTV cannot tell whether it is in front on the TV. Update the app.";

const SCREEN_TEXT: Record<AppScreen, string> = {
  launching: "IPPYTV is in front on the TV and starting up.",
  onboarding: "IPPYTV is in front on the TV, showing the setup.",
  profiles: "IPPYTV is in front on the TV, showing the profile picker.",
  library: "IPPYTV is in front on the TV, showing the channel list.",
  player: "IPPYTV is in front on the TV, showing the player.",
  profile_editor: "IPPYTV is in front on the TV, showing profile editing.",
  football: "IPPYTV is in front on the TV, showing its TV schedule screen.",
};

/** One combined truth about what the TV shows. A pure function, so the rules can be tested. */
export function describeTvPresence(input: TvPresenceInput): TvPresence {
  if (!input.appConnected) {
    if (input.powerState === "off") {
      return { onScreen: false, showing: "apple_tv_off", message: "The Apple TV is off (asleep)." };
    }
    if (input.powerState === "on") {
      return { onScreen: false, showing: "not_in_front", message: NOT_IN_FRONT_MESSAGE };
    }
    return {
      onScreen: null,
      showing: "unknown",
      message: input.appleTVConfigured
        ? "IPPYTV is not connected to the bridge, and it is unknown whether the Apple TV is on, so it cannot be seen what the TV shows."
        : "IPPYTV is not connected to the bridge, and the bridge knows no Apple TV (IPPYTV_APPLETV, or the Claude Desktop extension's Apple TV setting), so it cannot see what the TV shows.",
    };
  }

  const foreground = input.foreground ?? input.state?.foreground;
  if (foreground === "background") {
    return { onScreen: false, showing: "not_in_front", message: NOT_IN_FRONT_MESSAGE };
  }
  if (foreground === "inactive") {
    return { onScreen: false, showing: "covered", message: COVERED_MESSAGE };
  }
  if (foreground !== "active") {
    return { onScreen: null, showing: "unknown", message: OLD_APP_MESSAGE };
  }

  const state = input.state;
  if (!state) return { onScreen: true, showing: "ippytv", message: "IPPYTV is in front on the TV." };
  const playback = state.playback;
  const channel = playback.channel?.name;
  if (state.screen === "player" && channel) {
    switch (playback.state) {
      case "playing":
        return { onScreen: true, showing: "channel", message: `${channel} is on the TV with picture.` };
      case "paused":
        return { onScreen: true, showing: "ippytv", message: `${channel} is on the TV, paused.` };
      case "failed":
        return {
          onScreen: true,
          showing: "ippytv",
          message: `IPPYTV is in front on the TV, but ${channel} could not be played${
            playback.statusText ? ` (${playback.statusText})` : ""
          }.`,
        };
      default:
        return {
          onScreen: true,
          showing: "ippytv",
          message: `IPPYTV is in front on the TV and starting ${channel} (no picture yet).`,
        };
    }
  }
  return { onScreen: true, showing: "ippytv", message: SCREEN_TEXT[state.screen] ?? "IPPYTV is in front on the TV." };
}
