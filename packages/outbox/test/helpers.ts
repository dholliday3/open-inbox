import type { Clock } from "@dholliday3/open-inbox-core";
import type { Dispatcher, DispatchInput } from "../src/index.js";

/** A clock that only moves when the test says so; timers fire as it passes them. */
export class ManualClock implements Clock {
  private timers: Array<{ at: number; fn: () => void }> = [];
  constructor(private time = Date.parse("2026-12-17T18:00:00Z")) {}
  now(): Date {
    return new Date(this.time);
  }
  setTimer(fn: () => void, ms: number): () => void {
    const timer = { at: this.time + ms, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t !== timer);
    };
  }
  advance(ms: number): void {
    this.time += ms;
    const due = this.timers.filter((t) => t.at <= this.time);
    this.timers = this.timers.filter((t) => t.at > this.time);
    for (const t of due) t.fn();
  }
}

/** A dispatcher that records every call and answers with a made-up provider id. */
export function recorder(kind = "slack"): { dispatcher: Dispatcher; calls: DispatchInput[] } {
  const calls: DispatchInput[] = [];
  return {
    calls,
    dispatcher: {
      kind,
      async send(input) {
        calls.push({ ...input, message: structuredClone(input.message) });
        return { providerMessageId: `p-${calls.length}` };
      },
    },
  };
}

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
