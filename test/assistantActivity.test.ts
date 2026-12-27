import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ACTIVITY_HARD_CAP_MS,
  AssistantActivity,
  type ActivitySnapshot,
} from "../src/assistantActivity.js";

describe("AssistantActivity", () => {
  let activity: AssistantActivity;
  let changes: ActivitySnapshot[];

  beforeEach(() => {
    vi.useFakeTimers();
    activity = new AssistantActivity();
    changes = [];
    activity.on("change", (snapshot: ActivitySnapshot) => changes.push(snapshot));
  });

  afterEach(() => {
    activity.dispose();
    vi.useRealTimers();
  });

  it("turns on, reports the remaining time and turns off idempotently", () => {
    activity.start();
    expect(activity.snapshot()).toEqual({ active: true, remainingMs: 60_000 });
    expect(changes).toEqual([{ active: true, remainingMs: 60_000 }]);

    activity.end();
    activity.end();
    expect(activity.snapshot()).toEqual({ active: false, remainingMs: 0 });
    expect(changes).toHaveLength(2);
    expect(changes[1]).toEqual({ active: false, remainingMs: 0 });
  });

  it("expires by itself after the idle timeout and announces it", () => {
    activity.start(20_000);
    vi.advanceTimersByTime(19_999);
    expect(activity.isActive).toBe(true);
    vi.advanceTimersByTime(1);
    expect(activity.isActive).toBe(false);
    expect(changes.map((change) => change.active)).toEqual([true, false]);
  });

  it("clamps the idle timeout to 15 s – 10 min", () => {
    activity.start(1_000);
    expect(activity.snapshot().remainingMs).toBe(15_000);
    activity.start(60 * 60_000);
    expect(activity.snapshot().remainingMs).toBe(600_000);
  });

  it("is extended by touches but only announces steps of at least 5 s", () => {
    activity.start(30_000);
    vi.advanceTimersByTime(3_000);
    activity.touch();
    expect(activity.snapshot().remainingMs).toBe(30_000);
    expect(changes).toHaveLength(1);

    vi.advanceTimersByTime(3_000);
    activity.touch();
    expect(changes).toHaveLength(2);
    expect(changes[1]).toEqual({ active: true, remainingMs: 30_000 });

    // A long call keeps it alive with its own budget.
    activity.touch(190_000);
    expect(activity.snapshot().remainingMs).toBe(190_000);
    vi.advanceTimersByTime(189_000);
    expect(activity.isActive).toBe(true);
  });

  it("never revives an expired or ended state", () => {
    activity.start(15_000);
    vi.advanceTimersByTime(15_000);
    activity.touch(190_000);
    expect(activity.isActive).toBe(false);

    activity.start();
    activity.end();
    activity.touch();
    expect(activity.isActive).toBe(false);
    expect(changes.map((change) => change.active)).toEqual([true, false, true, false]);
  });

  it("ends at the hard cap of 10 minutes however often it is touched, and a new start begins again", () => {
    activity.start(600_000);
    for (let elapsed = 0; elapsed < ACTIVITY_HARD_CAP_MS - 60_000; elapsed += 60_000) {
      vi.advanceTimersByTime(60_000);
      activity.touch(190_000);
    }
    expect(activity.snapshot().remainingMs).toBe(60_000);
    vi.advanceTimersByTime(60_000);
    expect(activity.isActive).toBe(false);
    expect(changes.at(-1)).toEqual({ active: false, remainingMs: 0 });

    activity.start();
    expect(activity.snapshot()).toEqual({ active: true, remainingMs: 60_000 });
  });

  it("expires on a touch that arrives after the deadline even if the timer has not run", () => {
    let now = 1_000_000;
    const clocked = new AssistantActivity(() => now);
    const seen: boolean[] = [];
    clocked.on("change", (snapshot: ActivitySnapshot) => seen.push(snapshot.active));
    clocked.start(15_000);
    now += 16_000;
    clocked.touch();
    expect(clocked.isActive).toBe(false);
    expect(seen).toEqual([true, false]);
    clocked.dispose();
  });
});
