import { createHmac, timingSafeEqual } from "node:crypto";
import {
  type Clock,
  type Inbox,
  type IncomingEvent,
  Refusal,
  type SourcePack,
} from "@dholliday3/open-inbox-core";

/** A clock that only moves when the test says so, firing timers in order. */
export class ManualClock implements Clock {
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private next = 0;
  private time: number;

  constructor(time = Date.parse("2026-12-17T09:00:00Z")) {
    this.time = time;
  }

  now(): Date {
    return new Date(this.time);
  }

  setTimer(fn: () => void, ms: number): () => void {
    const id = this.next++;
    this.timers.push({ at: this.time + ms, fn, id });
    return () => {
      this.timers = this.timers.filter((t) => t.id !== id);
    };
  }

  /** Moves time forward, firing each due timer and waiting for the inbox to go idle after it. */
  async advance(ms: number, inbox?: Inbox): Promise<void> {
    const target = this.time + ms;
    await inbox?.idle();
    for (;;) {
      const due = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.time = Math.max(this.time, due.at);
      due.fn();
      await inbox?.idle();
    }
    this.time = target;
  }
}

export const SECRET = "test-secret";

export function sign(body: string, secret = SECRET): string {
  return createHmac("sha256", secret).update(body).digest("hex");
}

/** A pack that signs like a real provider: HMAC-SHA256 of the raw body in `x-test-signature`. */
export function testPack(name = "test", secret = SECRET): SourcePack {
  return {
    name,
    signed: true,
    verify({ headers, rawBody }) {
      const given = Buffer.from(headers.get("x-test-signature") ?? "", "hex");
      const expected = createHmac("sha256", secret).update(rawBody).digest();
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        throw new Refusal("bad_signature", "The x-test-signature header doesn't match the body.");
      }
    },
    parse({ rawBody }) {
      const body = JSON.parse(new TextDecoder().decode(rawBody)) as Array<Record<string, unknown>>;
      return body.map((e) => ({
        sourceEventId: String(e.id),
        type: String(e.type ?? "thing.happened"),
        subject: e.subject === undefined ? undefined : String(e.subject),
        trust: "internal",
        occurredAt: new Date(String(e.at ?? "2026-12-17T08:59:00Z")),
        payload: (e.payload as IncomingEvent["payload"]) ?? {},
        ...(e.version !== undefined ? { subjectVersion: String(e.version) } : {}),
        ...(e.urgency === "high" ? { urgency: "high" as const } : {}),
      }));
    },
  };
}

export function request(
  events: Array<Record<string, unknown>>,
  init: { secret?: string; headers?: Record<string, string> } = {},
): Request {
  const body = JSON.stringify(events);
  return new Request("https://agent.test/eve/v1/inbox/test", {
    method: "POST",
    body,
    headers: {
      "content-type": "application/json",
      "x-test-signature": sign(body, init.secret),
      ...init.headers,
    },
  });
}

export function incoming(id: string, extra: Partial<IncomingEvent> = {}): IncomingEvent {
  return {
    sourceEventId: id,
    type: "thing.happened",
    trust: "internal",
    occurredAt: new Date("2026-12-17T08:59:00Z"),
    payload: {},
    ...extra,
  };
}
