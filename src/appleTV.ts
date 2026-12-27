import { execFile } from "node:child_process";
import { isIP } from "node:net";
import { isRemoteChannelId } from "./protocol.js";

/**
 * The Apple TV level goes through pyatv's `atvremote`. (`atvscript` has JSON
 * output, but supports neither turn_on, power_state nor launch_app.)
 * Credentials come from pyatv's own storage file (~/.pyatv.conf), which
 * `atvremote wizard` fills in.
 */

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunError extends Error {
  code?: string | number;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
}

export type CommandRunner = (file: string, args: string[], timeoutMs: number) => Promise<RunResult>;

export const defaultRunner: CommandRunner = (file, args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { timeout: timeoutMs, killSignal: "SIGKILL", maxBuffer: 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (error) {
          const failure = error as RunError;
          if (failure.code === "ENOENT" || failure.killed || failure.signal) {
            reject(failure);
            return;
          }
          resolve({
            stdout: String(stdout),
            stderr: String(stderr),
            exitCode: typeof failure.code === "number" ? failure.code : 1,
          });
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr), exitCode: 0 });
      },
    );
  });

export type AppleTVErrorCode = "not_configured" | "not_installed" | "not_found" | "not_paired" | "timeout" | "failed";

export class AppleTVError extends Error {
  constructor(
    readonly code: AppleTVErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "AppleTVError";
  }
}

export const REMOTE_KEYS = [
  "up",
  "down",
  "left",
  "right",
  "select",
  "menu",
  "home",
  "play_pause",
  "play",
  "pause",
] as const;
export type RemoteKey = (typeof REMOTE_KEYS)[number];

export type PowerState = "on" | "off" | "unknown";

/** The bundle id is `dk.ippytv` for every IPPYTV target (see project.yml). */
export const DEFAULT_APP_BUNDLE_ID = "dk.ippytv";

export interface AppleTVOptions {
  target: string | undefined;
  executable?: string;
  /** Used when the Apple TV will not open the `ippytv://` link directly. */
  bundleId?: string;
  runner?: CommandRunner;
  timeoutMs?: number;
}

export class AppleTVController {
  readonly target: string | undefined;
  readonly bundleId: string;
  private readonly executable: string;
  private readonly runner: CommandRunner;
  private readonly timeoutMs: number;

  constructor(options: AppleTVOptions) {
    this.target = options.target?.trim() || undefined;
    this.executable = options.executable ?? "atvremote";
    const bundleId = options.bundleId?.trim() || DEFAULT_APP_BUNDLE_ID;
    if (!/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(bundleId)) {
      throw new AppleTVError("failed", `Invalid bundle id: ${bundleId}.`);
    }
    this.bundleId = bundleId;
    this.runner = options.runner ?? defaultRunner;
    this.timeoutMs = options.timeoutMs ?? 20_000;
  }

  get isConfigured(): boolean {
    return this.target !== undefined;
  }

  /** The arguments that select the device: `-s <ip>` for an address, otherwise `--id`. */
  deviceArgs(): string[] {
    if (!this.target) return [];
    return isIP(this.target) ? ["-s", this.target] : ["--id", this.target];
  }

  async turnOn(): Promise<void> {
    await this.run("turn_on");
  }

  async turnOff(): Promise<void> {
    await this.run("turn_off");
  }

  async powerState(): Promise<PowerState> {
    const output = await this.run("power_state");
    const match = /PowerState\.(On|Off|Unknown)/i.exec(output);
    return (match?.[1]?.toLowerCase() as PowerState | undefined) ?? "unknown";
  }

  async launchUrl(url: string): Promise<void> {
    if (url.includes(",")) {
      // atvremote splits the argument after '=' at commas.
      throw new AppleTVError("failed", "The link must not contain commas.");
    }
    await this.run(`launch_app=${url}`);
  }

  /** Opens IPPYTV by bundle id (without a deep link). */
  async launchApp(): Promise<void> {
    await this.run(`launch_app=${this.bundleId}`);
  }

  async press(key: RemoteKey): Promise<void> {
    if (!REMOTE_KEYS.includes(key)) throw new AppleTVError("failed", `Unknown key: ${String(key)}.`);
    await this.run(key);
  }

  private async run(command: string): Promise<string> {
    if (!this.target) {
      throw new AppleTVError(
        "not_configured",
        "No Apple TV is configured. Set IPPYTV_APPLETV to the Apple TV's IP address or pyatv id (in the Claude Desktop extension: its Apple TV setting).",
      );
    }
    let result: RunResult;
    try {
      result = await this.runner(this.executable, [...this.deviceArgs(), command], this.timeoutMs);
    } catch (error) {
      const failure = error as RunError;
      if (failure.code === "ENOENT") {
        throw new AppleTVError(
          "not_installed",
          "pyatv is not installed (atvremote was not found). Run `pipx install pyatv`, or set IPPYTV_ATVREMOTE to its path (in the Claude Desktop extension: its atvremote setting).",
        );
      }
      if (failure.killed || failure.signal || failure.code === "ETIMEDOUT") {
        throw new AppleTVError("timeout", "The Apple TV is not responding (timeout). Check that it is on the network.");
      }
      throw new AppleTVError("failed", `atvremote could not be run: ${shorten(failure.message)}`);
    }
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.exitCode === 0) return result.stdout;
    throw classifyFailure(output, this.target);
  }
}

function classifyFailure(output: string, target: string): AppleTVError {
  const text = output.toLowerCase();
  const pairHint = isIP(target) ? `atvremote -s ${target} wizard` : `atvremote --id ${target} wizard`;
  if (/could not find|no device|device_not_found|not found any|no apple tv/.test(text)) {
    return new AppleTVError(
      "not_found",
      "The Apple TV was not found on the network. Check IPPYTV_APPLETV (in the Claude Desktop extension: its Apple TV setting), and that the Apple TV and the server are on the same network.",
    );
  }
  if (/authentication|not supported|notimplemented|credentials|pair|not authorized|unauthorized/.test(text)) {
    return new AppleTVError("not_paired", `The Apple TV is not paired with pyatv. Run \`${pairHint}\` and pair both Companion and AirPlay.`);
  }
  if (/timeout|timed out/.test(text)) {
    return new AppleTVError("timeout", "The Apple TV is not responding (timeout). Check that it is on the network.");
  }
  return new AppleTVError("failed", `The Apple TV command failed: ${shorten(lastLine(output))}`);
}

function lastLine(output: string): string {
  const lines = output
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return lines.at(-1) ?? "unknown error";
}

function shorten(value: string): string {
  const cleaned = value.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "[address]").trim();
  return cleaned.length > 200 ? `${cleaned.slice(0, 200)}…` : cleaned;
}

/** Deep link that starts a channel: remote ids as `channel=`, otherwise `name=`. */
export function buildPlayDeepLink(channel: string): string {
  const value = channel.trim();
  if (isRemoteChannelId(value)) return `ippytv://play?channel=${value}`;
  return `ippytv://play?name=${encodeURIComponent(value)}`;
}

export const OPEN_DEEP_LINK = "ippytv://open";
