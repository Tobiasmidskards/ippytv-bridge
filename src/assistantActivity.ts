import { EventEmitter } from "node:events";

/** Expiry without tool calls when the assistant does not choose one itself. */
export const ACTIVITY_DEFAULT_IDLE_MS = 60_000;
export const ACTIVITY_MIN_IDLE_MS = 15_000;
export const ACTIVITY_MAX_IDLE_MS = 600_000;
/** Hard cap from `start`: the state can never last longer, however often it is extended. */
export const ACTIVITY_HARD_CAP_MS = 600_000;
/** An extension is only announced once the expiry has moved at least this much since the last announcement. */
export const ACTIVITY_NOTIFY_STEP_MS = 5_000;

/** Worst case for long-running tools; they keep the state alive while they run. */
export const ACTIVITY_TOOL_BUDGET_MS: Readonly<Record<string, number>> = {
  ippytv_refresh_library: 190_000,
  ippytv_switch_profile: 190_000,
  ippytv_probe_channels: 100_000,
  ippytv_find_alternatives: 100_000,
  // May wait for the app to connect or come to the front after launch_app, and then for the picture.
  ippytv_play_channel: 90_000,
  appletv_open_ippytv: 90_000,
};

export interface ActivitySnapshot {
  active: boolean;
  /** 0 when the state is not active. */
  remainingMs: number;
}

/**
 * "AI at work": whether an assistant is controlling IPPYTV right now. The state expires
 * on its own after `idle` without an extension, and always no later than `ACTIVITY_HARD_CAP_MS`
 * after `start`. An extension never revives an expired state.
 *
 * Emits `change` when it turns on, turns off, expires, or the expiry moves at least
 * `ACTIVITY_NOTIFY_STEP_MS` forward compared with the last `change`.
 */
export class AssistantActivity extends EventEmitter {
  private active = false;
  private expiresAt = 0;
  private hardDeadline = 0;
  private idleMs = ACTIVITY_DEFAULT_IDLE_MS;
  private notifiedExpiresAt = 0;
  private timer: NodeJS.Timeout | null = null;

  constructor(private readonly now: () => number = () => Date.now()) {
    super();
  }

  get isActive(): boolean {
    return this.active;
  }

  start(idleMs: number = ACTIVITY_DEFAULT_IDLE_MS): void {
    const now = this.now();
    this.idleMs = clampIdle(idleMs);
    this.active = true;
    this.hardDeadline = now + ACTIVITY_HARD_CAP_MS;
    this.expiresAt = Math.min(now + this.idleMs, this.hardDeadline);
    this.schedule();
    this.notify();
  }

  /** Extends to at least `now + max(minMs, idle)`, but only while the state is active. */
  touch(minMs: number = this.idleMs): void {
    if (!this.active) return;
    const now = this.now();
    if (now >= this.expiresAt) {
      this.expire();
      return;
    }
    const candidate = Math.min(now + Math.max(minMs, this.idleMs), this.hardDeadline);
    if (candidate <= this.expiresAt) return;
    this.expiresAt = candidate;
    this.schedule();
    if (this.expiresAt - this.notifiedExpiresAt >= ACTIVITY_NOTIFY_STEP_MS) this.notify();
  }

  end(): void {
    if (!this.active) return;
    this.active = false;
    this.clearTimer();
    this.notify();
  }

  snapshot(): ActivitySnapshot {
    if (!this.active) return { active: false, remainingMs: 0 };
    return { active: true, remainingMs: Math.max(0, this.expiresAt - this.now()) };
  }

  /** Stops the timer without announcing anything (when the bridge shuts down). */
  dispose(): void {
    this.clearTimer();
  }

  private expire(): void {
    this.active = false;
    this.clearTimer();
    this.notify();
  }

  private schedule(): void {
    this.clearTimer();
    const delay = Math.max(0, this.expiresAt - this.now());
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.active) return;
      if (this.now() >= this.expiresAt) {
        this.expire();
      } else {
        this.schedule();
      }
    }, delay);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private notify(): void {
    this.notifiedExpiresAt = this.active ? this.expiresAt : 0;
    this.emit("change", this.snapshot());
  }
}

function clampIdle(idleMs: number): number {
  if (!Number.isFinite(idleMs)) return ACTIVITY_DEFAULT_IDLE_MS;
  return Math.min(ACTIVITY_MAX_IDLE_MS, Math.max(ACTIVITY_MIN_IDLE_MS, idleMs));
}
