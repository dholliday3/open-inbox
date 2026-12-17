import type { Clock } from "@open-inbox/core";
import type { Dispatcher, DispatchInput } from "../src/index.js";

/** A clock that only moves when the test says so. The outbox sets no timers. */
export class ManualClock implements Clock {
  constructor(private time = Date.parse("2026-12-17T18:00:00Z")) {}
  now(): Date {
    return new Date(this.time);
  }
  setTimer(): () => void {
    return () => {};
  }
  advance(ms: number): void {
    this.time += ms;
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
        calls.push(structuredClone(input));
        return { providerMessageId: `p-${calls.length}` };
      },
    },
  };
}

export const MINUTE = 60_000;
export const HOUR = 3_600_000;
