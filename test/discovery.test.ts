import { describe, expect, it } from "vitest";
import { loadConfig, defaultBridgeName } from "../src/config.js";
import { announceBridge, type AnnouncedService, type MdnsPublisher } from "../src/discovery.js";

class FakePublisher implements MdnsPublisher {
  published: AnnouncedService[] = [];
  stopped = false;
  publish(service: AnnouncedService): void {
    this.published.push(service);
  }
  async stop(): Promise<void> {
    this.stopped = true;
  }
}

describe("mDNS announcement", () => {
  it("announces the app endpoint as _ippytv-bridge._tcp with its port and path", async () => {
    const publisher = new FakePublisher();
    const announcement = announceBridge({ name: "IPPYTV-bro på home", port: 8787, publisher });
    expect(publisher.published).toEqual([
      { name: "IPPYTV-bro på home", type: "ippytv-bridge", port: 8787, txt: { path: "/app", protocol: "1" } },
    ]);
    await announcement.stop();
    expect(publisher.stopped).toBe(true);
  });

  it("survives a publisher that throws", () => {
    const messages: string[] = [];
    const publisher: MdnsPublisher = {
      publish() {
        throw new Error("no multicast");
      },
      stop: async () => {},
    };
    announceBridge({ name: "x", port: 1, publisher, log: (message) => messages.push(message) });
    expect(messages.join("\n")).toContain("no multicast");
  });

  it("is on by default, can be turned off, and has a readable name", () => {
    expect(loadConfig({}).mdns).toBe(true);
    expect(loadConfig({ IPPYTV_BRIDGE_MDNS: "0" }).mdns).toBe(false);
    expect(loadConfig({ IPPYTV_BRIDGE_MDNS: "off" }).mdns).toBe(false);
    expect(loadConfig({ IPPYTV_BRIDGE_NAME: "Home" }).bridgeName).toBe("Home");
    expect(defaultBridgeName("media-server.lan")).toBe("IPPYTV-bro på media-server");
    expect(loadConfig({}).appBundleId).toBe("dk.ippytv");
  });
});
