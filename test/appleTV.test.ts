import { describe, expect, it } from "vitest";
import { AppleTVController, AppleTVError, buildPlayDeepLink } from "../src/appleTV.js";
import { fakeRunner, runError } from "./fakeRunner.js";

describe("AppleTVController", () => {
  it("selects the device with -s for an IP address and --id otherwise", async () => {
    const byIP = fakeRunner();
    await new AppleTVController({ target: "10.0.0.30", runner: byIP.runner }).turnOn();
    expect(byIP.calls[0]).toEqual({ file: "atvremote", args: ["-s", "10.0.0.30", "turn_on"] });

    const byID = fakeRunner();
    await new AppleTVController({ target: "AA:BB:CC:DD:EE:FF", executable: "/usr/local/bin/atvremote", runner: byID.runner }).press(
      "menu",
    );
    expect(byID.calls[0]).toEqual({ file: "/usr/local/bin/atvremote", args: ["--id", "AA:BB:CC:DD:EE:FF", "menu"] });
  });

  it("parses the power state", async () => {
    const fake = fakeRunner(() => ({ stdout: "PowerState.Off\n" }));
    expect(await new AppleTVController({ target: "10.0.0.2", runner: fake.runner }).powerState()).toBe("off");
  });

  it("launches a deep link as a single atvremote argument", async () => {
    const fake = fakeRunner();
    const tv = new AppleTVController({ target: "10.0.0.2", runner: fake.runner });
    await tv.launchUrl(buildPlayDeepLink("NRK1, Oslo"));
    expect(fake.commands()).toEqual(["launch_app=ippytv://play?name=NRK1%2C%20Oslo"]);
  });

  it("builds channel links for remote ids and name links for names", () => {
    expect(buildPlayDeepLink("c_0123456789abcdef01234567")).toBe("ippytv://play?channel=c_0123456789abcdef01234567");
    expect(buildPlayDeepLink("DR1")).toBe("ippytv://play?name=DR1");
    expect(buildPlayDeepLink("Ø&=?")).toBe("ippytv://play?name=%C3%98%26%3D%3F");
  });

  it("maps failures to clear errors", async () => {
    const cases: Array<[Parameters<typeof fakeRunner>[0], string]> = [
      [() => runError({ code: "ENOENT" }), "not_installed"],
      [() => runError({ killed: true, signal: "SIGKILL" }), "timeout"],
      [() => ({ exitCode: 1, stderr: "ERROR Could not find any Apple TV on current network" }), "not_found"],
      [() => ({ exitCode: 1, stderr: "pyatv.exceptions.AuthenticationError: not authenticated" }), "not_paired"],
      [() => ({ exitCode: 1, stderr: "something odd at http://x.example/secret" }), "failed"],
    ];
    for (const [respond, code] of cases) {
      const tv = new AppleTVController({ target: "10.0.0.2", runner: fakeRunner(respond).runner });
      const error = await tv.turnOn().catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(AppleTVError);
      expect((error as AppleTVError).code).toBe(code);
      expect((error as AppleTVError).message).not.toContain("http://");
    }
  });

  it("explains a missing configuration", async () => {
    const tv = new AppleTVController({ target: undefined, runner: fakeRunner().runner });
    expect(tv.isConfigured).toBe(false);
    await expect(tv.turnOn()).rejects.toMatchObject({ code: "not_configured" });
  });
});

describe("AppleTVController.launchApp", () => {
  it("opens IPPYTV by its bundle id, configurable but validated", async () => {
    const fake = fakeRunner();
    await new AppleTVController({ target: "10.0.0.2", runner: fake.runner }).launchApp();
    await new AppleTVController({ target: "10.0.0.2", runner: fake.runner, bundleId: "dk.ippytv.beta" }).launchApp();
    expect(fake.commands()).toEqual(["launch_app=dk.ippytv", "launch_app=dk.ippytv.beta"]);
    expect(() => new AppleTVController({ target: "10.0.0.2", bundleId: "dk.ippytv,turn_off" })).toThrow(AppleTVError);
  });
});
