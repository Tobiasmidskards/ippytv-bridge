import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { AppLink, type AppLinkOptions } from "../src/appLink.js";
import type { AssistantActivity } from "../src/assistantActivity.js";
import { DeviceStore } from "../src/deviceStore.js";
import { PairingService } from "../src/pairing.js";
import type { AppForeground, AppState, Channel } from "../src/protocol.js";

export function tempStatePath(): { path: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "ippytv-bridge-test-"));
  return { path: join(dir, "nested", "state.json"), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export async function startLink(options: Partial<AppLinkOptions> = {}, activity?: AssistantActivity) {
  const temp = tempStatePath();
  const store = new DeviceStore(temp.path);
  const pairing = new PairingService(store);
  const link = new AppLink(pairing, options, () => {}, activity);
  const port = await link.start("127.0.0.1", 0);
  return {
    store,
    pairing,
    link,
    port,
    url: `ws://127.0.0.1:${port}/app`,
    async close() {
      await link.stop();
      temp.cleanup();
    },
  };
}

export type Message = Record<string, any>;

/** A small WebSocket client that behaves like IPPYTV. */
export class FakeApp {
  readonly messages: Message[] = [];
  closeCode: number | null = null;
  private waiters: Array<{ predicate: (message: Message) => boolean; resolve: (message: Message) => void }> = [];
  handler: ((method: string, params: Message) => { ok: true; result: unknown } | { ok: false; error: { code: string; message: string } } | null) | null = null;

  private constructor(readonly socket: WebSocket) {
    socket.on("message", (data) => {
      const message = JSON.parse(data.toString()) as Message;
      this.messages.push(message);
      if (message.type === "request" && this.handler) {
        const reply = this.handler(message.method, message.params ?? {});
        if (reply) this.send({ type: "response", id: message.id, ...reply });
      }
      for (const waiter of [...this.waiters]) {
        if (waiter.predicate(message)) {
          this.waiters.splice(this.waiters.indexOf(waiter), 1);
          waiter.resolve(message);
        }
      }
    });
    socket.on("close", (code) => {
      this.closeCode = code;
    });
  }

  static connect(url: string): Promise<FakeApp> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url);
      socket.once("open", () => resolve(new FakeApp(socket)));
      socket.once("error", reject);
    });
  }

  send(message: unknown): void {
    this.socket.send(JSON.stringify(message));
  }

  next(predicate: (message: Message) => boolean = () => true, timeoutMs = 3_000): Promise<Message> {
    const existing = this.messages.find(predicate);
    if (existing) {
      this.messages.splice(this.messages.indexOf(existing), 1);
      return Promise.resolve(existing);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for message")), timeoutMs);
      this.waiters.push({
        predicate,
        resolve: (message) => {
          clearTimeout(timer);
          this.messages.splice(this.messages.indexOf(message), 1);
          resolve(message);
        },
      });
    });
  }

  closed(timeoutMs = 3_000): Promise<number> {
    if (this.closeCode !== null) return Promise.resolve(this.closeCode);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timeout waiting for close")), timeoutMs);
      this.socket.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  pair(code: string) {
    this.send({ type: "pair", protocol: 1, code, deviceName: "Living Room", platform: "tvOS", appVersion: "1.0.2" });
    return this.next((message) => message.type === "paired" || message.type === "rejected");
  }

  hello(token: string) {
    this.send({ type: "hello", protocol: 1, token, deviceName: "Living Room", platform: "tvOS", appVersion: "1.0.2" });
    return this.next((message) => message.type === "welcome" || message.type === "rejected");
  }

  close(): void {
    this.socket.close();
  }
}

/** Creates a paired device and a connected FakeApp. */
export async function pairedApp(url: string, pairing: PairingService): Promise<{ app: FakeApp; token: string }> {
  const { code } = pairing.createCode();
  const app = await FakeApp.connect(url);
  const reply = await app.pair(code);
  if (reply.type !== "paired") throw new Error(`pairing failed: ${reply.reason}`);
  return { app, token: reply.token };
}

// Fixture: the app's internal data contains credential-bearing URLs that must
// never reach an MCP response. The fake app deliberately sends one of them to
// test the bridge's last line of defence.
export const SECRET_USER = "secretuser";
export const SECRET_PASS = "secretpass";
export const INTERNAL_STREAM = `http://provider.example:8080/live/${SECRET_USER}/${SECRET_PASS}/101.m3u8`;

export const CHANNELS: Channel[] = [
  {
    id: "c_0123456789abcdef01234567",
    number: 1,
    name: "DR1",
    group: "Nordic",
    isFavorite: true,
    now: { title: "TV Avisen", start: "2026-12-05T18:30:00Z", end: "2026-12-05T19:00:00Z" },
  },
  { id: "c_89abcdef0123456789abcdef", number: 2, name: "NRK1, Oslo", group: "Nordic", isFavorite: false, now: null },
];

/** `foreground: null` gives the state of an app from before the visibility check. */
export function stateFor(
  channel: Channel | null,
  playback: AppState["playback"]["state"],
  foreground: AppForeground | null = "active",
): AppState {
  return {
    ...(foreground ? { foreground } : {}),
    screen: channel ? "player" : "library",
    profileName: "Home",
    libraryLoaded: true,
    channelCount: CHANNELS.length,
    playback: {
      state: playback,
      statusText: playback === "playing" ? "Playing live" : "Connecting to the channel",
      isFullscreen: channel !== null,
      channel,
      now: channel?.now ?? null,
      next: null,
    },
    updatedAt: "2026-12-05T18:42:10Z",
  };
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
