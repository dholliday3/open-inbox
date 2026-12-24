import { createHmac } from "node:crypto";
import { OpenInboxError, Refusal } from "@dholliday3/open-inbox-core";
import { describe, expect, it } from "vitest";
import {
  type Dispatcher,
  type DispatchInput,
  memoryOutboxStorage,
  type OutboxOptions,
  openOutbox,
  PermanentDispatchError,
  quietUntil,
  resendDispatcher,
  slackDispatcher,
  webhookDispatcher,
} from "../src/index.js";
import { HOUR, ManualClock, MINUTE, recorder } from "./helpers.js";

function setup(extra: Partial<OutboxOptions> = {}, clock = new ManualClock()) {
  const slack = recorder("slack");
  const email = recorder("email");
  const outbox = openOutbox({
    storage: memoryOutboxStorage(),
    destinations: { slack: slack.dispatcher, email: email.dispatcher },
    approve: async () => "pending",
    clock,
    ...extra,
  });
  return { clock, slack, email, outbox };
}

const EMAIL = {
  destination: "email",
  recipient: "pro@example.com",
  subject: "S",
  body: "B",
  idempotencyKey: "email-1",
};

/** A recipient lock that a stopped process no longer holds. */
const runLocked = async (args: unknown[]) => ({
  acquired: true as const,
  value: await (args[3] as () => Promise<unknown>)(),
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("outbox safety", () => {
  it("aborts a send that hangs past sendTimeoutMs and retries it once, with one delivery", async () => {
    const clock = new ManualClock();
    const calls: DispatchInput[] = [];
    let delivered = 0;
    const hangsOnce: Dispatcher = {
      kind: "slack",
      send(input) {
        calls.push(input);
        if (calls.length > 1) {
          delivered += 1;
          return Promise.resolve({ providerMessageId: "p-2" });
        }
        return new Promise((_, reject) =>
          input.signal.addEventListener("abort", () => reject(input.signal.reason)),
        );
      },
    };
    const { outbox } = setup(
      { destinations: { slack: hangsOnce }, approve: undefined, sendTimeoutMs: 10_000 },
      clock,
    );
    await outbox.send({ destination: "slack", recipient: "C1", body: "x", idempotencyKey: "t1" });
    const first = outbox.dispatch();
    await tick();
    clock.advance(10_000);
    await first;
    expect(calls[0]?.signal.aborted).toBe(true);
    expect((await outbox.inspect()).messages[0]).toMatchObject({ status: "failed", attempts: 1 });
    clock.advance(MINUTE);
    await outbox.sweep();
    expect(delivered).toBe(1);
    expect((await outbox.inspect()).messages[0]).toMatchObject({ status: "sent", attempts: 2 });
  });

  it("takes the app's own sender: one that returns nothing sends once, and its errors decide the retry", async () => {
    const clock = new ManualClock();
    const posts: string[] = [];
    const errors = [new Error("rate limited"), new PermanentDispatchError("no such channel")];
    const own: Dispatcher = {
      kind: "app-slack",
      async send({ message }) {
        posts.push(`${message.recipient}: ${message.body}`);
        const error = message.recipient === "C0FAIL" ? errors.shift() : undefined;
        if (error) throw error;
      },
    };
    const { outbox } = setup({ destinations: { slack: own } }, clock);
    const send = (recipient: string) =>
      outbox.send({ destination: "slack", recipient, body: "Hi", idempotencyKey: recipient });
    await send("C0TEAM");
    await send("C0FAIL");
    for (let i = 0; i < 4; i++) {
      await outbox.sweep();
      await clock.advance(HOUR);
    }
    expect(posts).toEqual(["C0TEAM: Hi", "C0FAIL: Hi", "C0FAIL: Hi"]);
    const { messages } = await outbox.inspect({});
    expect(messages.map((m) => [m.recipient, m.status, m.reason, m.providerMessageId])).toEqual([
      ["C0TEAM", "sent", null, null],
      ["C0FAIL", "dead", "permanent_error", null],
    ]);
  });

  it("refuses a sendTimeoutMs that isn't shorter than the lease", () => {
    expect(() => setup({ leaseMs: 60_000, sendTimeoutMs: 60_000 })).toThrow(OpenInboxError);
  });

  it("holds a retry that lands in quiet hours until they end", async () => {
    const clock = new ManualClock(Date.parse("2026-12-18T04:59:00Z")); // 20:59 in Los Angeles
    let calls = 0;
    const flaky: Dispatcher = {
      kind: "slack",
      async send() {
        calls += 1;
        if (calls === 1) throw new Error("socket hang up");
        return { providerMessageId: "p" };
      },
    };
    const { outbox } = setup(
      {
        destinations: { slack: flaky },
        approve: undefined,
        quietHours: [{ timeZone: "America/Los_Angeles", start: 21, end: 8 }],
        retry: { attempts: 5, baseMs: 2 * MINUTE, maxMs: 2 * MINUTE },
      },
      clock,
    );
    await outbox.send({ destination: "slack", recipient: "C1", body: "x", idempotencyKey: "r1" });
    await outbox.sweep();
    clock.advance(5 * MINUTE);
    await outbox.sweep();
    expect(calls).toBe(1);
    expect((await outbox.inspect()).messages[0]).toMatchObject({ status: "held", reason: "quiet_hours" });
    expect((await outbox.inspect()).messages[0]?.notBefore?.toISOString()).toBe("2026-12-18T16:00:00.000Z");
  });

  it("never puts a message whose send failed into a digest once quiet hours have held it", async () => {
    const clock = new ManualClock(Date.parse("2026-12-18T04:58:00Z")); // 20:58 in Los Angeles
    const arrived = new Map<string, string>();
    const losesOneResponse: Dispatcher = {
      kind: "slack",
      async send({ message, idempotencyKey }) {
        arrived.set(idempotencyKey, message.body);
        if (arrived.size === 1 && message.attempts === 1) throw new Error("socket hang up");
        return { providerMessageId: "p" };
      },
    };
    const { outbox } = setup(
      {
        destinations: { slack: losesOneResponse },
        approve: undefined,
        startQuiet: false,
        quietHours: [{ timeZone: "America/Los_Angeles", start: 21, end: 8 }],
        retry: { baseMs: 2 * MINUTE },
      },
      clock,
    );
    const post = (body: string) =>
      outbox.send({ destination: "slack", recipient: "C1", body, idempotencyKey: body });
    await post("first");
    await outbox.sweep();
    clock.advance(MINUTE);
    await post("second");
    await outbox.sweep();
    await post("third");
    await outbox.sweep();
    for (const wait of [2 * MINUTE, HOUR, 12 * HOUR]) {
      clock.advance(wait);
      await outbox.sweep();
    }
    expect([...arrived.values()]).toEqual(["first", "second", "third"]);
  });

  it("refuses an idempotency key reused for different content", async () => {
    const { outbox } = setup();
    await outbox.send({ destination: "slack", recipient: "C1", body: "hi", idempotencyKey: "same" });
    await expect(
      outbox.send({ destination: "slack", recipient: "C1", body: "different", idempotencyKey: "same" }),
    ).rejects.toThrow(Refusal);
    await expect(
      outbox.send({ destination: "slack", recipient: "C2", body: "hi", idempotencyKey: "same" }),
    ).rejects.toThrow(Refusal);
  });

  it("sends once when the person answers while approve is still running", async () => {
    let outbox: ReturnType<typeof setup>["outbox"] | undefined;
    const made = setup({
      approve: async (message) => {
        await outbox?.decide({ id: message.id, answer: "yes", by: "daniel" });
        return "pending";
      },
    });
    outbox = made.outbox;
    await outbox.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "S",
      body: "B",
      idempotencyKey: "a1",
    });
    await outbox.sweep();
    made.clock.advance(HOUR);
    await outbox.sweep();
    expect(made.email.calls).toHaveLength(1);
    expect((await outbox.inspect()).messages[0]).toMatchObject({
      status: "sent",
      approval: "yes",
      decidedBy: "daniel",
    });
  });

  it("keeps a person's no when approve throws after they pressed it", async () => {
    let outbox: ReturnType<typeof setup>["outbox"] | undefined;
    let asked = 0;
    const made = setup({
      approve: async (message) => {
        asked += 1;
        await outbox?.decide({ id: message.id, answer: "no", by: "dana" });
        throw new Error("Slack timed out after posting");
      },
    });
    outbox = made.outbox;
    await outbox.send(EMAIL);
    for (let i = 0; i < 3; i += 1) {
      await outbox.sweep();
      made.clock.advance(HOUR);
    }
    expect(asked).toBe(1);
    expect(made.email.calls).toHaveLength(0);
    expect((await outbox.inspect()).messages[0]).toMatchObject({
      status: "declined",
      approval: "no",
      decidedBy: "dana",
    });
  });

  it("sends at once on a person's yes when approve throws after they pressed it", async () => {
    let outbox: ReturnType<typeof setup>["outbox"] | undefined;
    const made = setup({
      approve: async (message) => {
        await outbox?.decide({ id: message.id, answer: "yes" });
        throw new Error("Slack timed out after posting");
      },
    });
    outbox = made.outbox;
    await outbox.send(EMAIL);
    await outbox.sweep();
    expect(made.email.calls).toHaveLength(1);
  });

  it.each(["yes", "no"] as const)(
    "takes a person's %s after approve posted the question and then threw",
    async (answer) => {
      let asked = 0;
      const { outbox, clock, email } = setup({
        approve: async () => {
          asked += 1;
          throw new Error("Slack timed out after posting");
        },
      });
      const { id } = await outbox.send(EMAIL);
      await outbox.sweep();
      expect(await outbox.decide({ id, answer, by: "dana" })).toMatchObject({ approval: answer });
      expect(email.calls).toHaveLength(answer === "yes" ? 1 : 0);
      clock.advance(HOUR);
      await outbox.sweep();
      expect(asked).toBe(1);
      expect((await outbox.inspect()).messages[0]).toMatchObject({
        status: answer === "yes" ? "sent" : "declined",
        decidedBy: "dana",
      });
    },
  );

  it("asks again after approve throws, without running beforeSend on its own output", async () => {
    let asked = 0;
    const { outbox, clock, email } = setup({
      beforeSend: async (message) => ({ ...message, body: `${message.body} [signed]` }),
      approve: async () => {
        asked += 1;
        if (asked === 1) throw new Error("Slack is down");
        return "yes";
      },
    });
    await outbox.send(EMAIL);
    await outbox.sweep();
    clock.advance(HOUR);
    await outbox.sweep();
    expect(email.calls.map((c) => c.message.body)).toEqual(["B [signed]"]);
  });

  it("asks again when the process stopped while asking, a limited number of times", async () => {
    const storage = memoryOutboxStorage();
    const clock = new ManualClock();
    let asked = 0;
    const stopped = () => {
      // A process of its own: its lock and its timers die with it.
      const own = { ...storage, withRecipientLock: async (...a: unknown[]) => runLocked(a) };
      return setup(
        {
          storage: own as typeof storage,
          retry: { attempts: 3 },
          clock: { now: () => clock.now(), setTimer: () => () => {} },
          approve: () => {
            asked += 1;
            return new Promise(() => {});
          },
        },
        clock,
      ).outbox;
    };
    await stopped().send(EMAIL);
    for (let i = 0; i < 5; i += 1) {
      void stopped().dispatch();
      await tick();
      clock.advance(HOUR);
    }
    expect(asked).toBe(3);
    expect((await stopped().inspect()).messages[0]).toMatchObject({
      status: "dead",
      reason: "retries_exhausted",
    });
  });

  it.each(["yes", "no"] as const)(
    "keeps the %s a person gave a process that stalled until another one asked again",
    async (answer) => {
      const storage = memoryOutboxStorage();
      const own = { ...storage, withRecipientLock: async (...a: unknown[]) => runLocked(a) };
      const clock = new ManualClock();
      let press: (answer: "yes" | "no") => void = () => {};
      const stalled = setup(
        {
          storage: own as typeof storage,
          clock: { now: () => clock.now(), setTimer: () => () => {} },
          approve: () =>
            new Promise((resolve) => {
              press = resolve;
            }),
        },
        clock,
      );
      const other = setup({ storage: own as typeof storage }, clock);
      await stalled.outbox.send(EMAIL);
      const dispatching = stalled.outbox.dispatch();
      await tick();
      clock.advance(HOUR);
      expect(await other.outbox.sweep()).toMatchObject({ waitingApproval: 1 });
      press(answer);
      await dispatching;
      await other.outbox.sweep();
      expect(stalled.email.calls.length + other.email.calls.length).toBe(answer === "yes" ? 1 : 0);
      expect((await other.outbox.inspect()).messages[0]).toMatchObject({
        status: answer === "yes" ? "sent" : "declined",
        approval: answer,
      });
    },
  );

  it("doesn't ask twice while approve is still waiting for a person past the lease", async () => {
    const storage = memoryOutboxStorage();
    const clock = new ManualClock();
    let asked = 0;
    let press: (answer: "yes") => void = () => {};
    const approve = () => {
      asked += 1;
      return new Promise<"yes">((resolve) => {
        press = resolve;
      });
    };
    const { outbox, email } = setup({ storage, approve }, clock);
    const other = { ...storage, withRecipientLock: async (...a: unknown[]) => runLocked(a) };
    const second = setup({ storage: other as typeof storage, approve }, clock);
    await outbox.send(EMAIL);
    const dispatching = outbox.dispatch();
    await tick();
    for (let i = 0; i < 10; i += 1) {
      clock.advance(20_000);
      await tick();
      expect((await second.outbox.dispatch()).claimed).toBe(0);
    }
    press("yes");
    await dispatching;
    expect(asked).toBe(1);
    expect(email.calls).toHaveLength(1);
  });

  it("dead-letters a message whose process stops during every send", async () => {
    const storage = memoryOutboxStorage();
    const clock = new ManualClock();
    let posts = 0;
    const own = { ...storage, withRecipientLock: async (...a: unknown[]) => runLocked(a) };
    const stopped = () =>
      setup(
        {
          storage: own as typeof storage,
          retry: { attempts: 3 },
          clock: { now: () => clock.now(), setTimer: () => () => {} },
          approve: undefined,
          destinations: {
            slack: {
              kind: "slack",
              send: () => {
                posts += 1;
                return new Promise(() => {});
              },
            },
          },
        },
        clock,
      ).outbox;
    await stopped().send({ destination: "slack", recipient: "C1", body: "hi", idempotencyKey: "s1" });
    for (let i = 0; i < 6; i += 1) {
      void stopped().dispatch();
      await tick();
      clock.advance(HOUR);
    }
    expect(posts).toBe(3);
    expect((await stopped().inspect()).messages[0]).toMatchObject({
      status: "dead",
      reason: "retries_exhausted",
    });
  });

  it("still paces a backlog that built up while beforeSend was failing", async () => {
    let down = true;
    const { outbox, clock, slack } = setup({
      startQuiet: false,
      beforeSend: async (message) => {
        if (down) throw new Error("db down");
        return message;
      },
    });
    for (let i = 0; i < 5; i += 1) {
      await outbox.send({ destination: "slack", recipient: "C1", body: `m${i}`, idempotencyKey: `p${i}` });
    }
    await outbox.sweep();
    down = false;
    clock.advance(MINUTE);
    await outbox.sweep();
    expect(slack.calls).toHaveLength(1);
    expect((await outbox.inspect({ status: ["held"] })).messages.map((m) => m.reason)).toEqual(
      Array(4).fill("pacing"),
    );
  });

  it("keeps sending to others while formatDigest throws, and dead-letters the digest's messages", async () => {
    const { outbox, clock, slack } = setup({
      startQuiet: false,
      retry: { attempts: 2 },
      formatDigest: () => {
        throw new Error("template bug");
      },
    });
    const post = (recipient: string, body: string) =>
      outbox.send({ destination: "slack", recipient, body, idempotencyKey: `${recipient}-${body}` });
    for (const body of ["a0", "a1", "a2"]) await post("A", body);
    await outbox.sweep();
    clock.advance(2 * HOUR);
    await post("B", "b0");
    await outbox.sweep();
    expect(slack.calls.map((c) => c.message.body)).toEqual(["a0", "b0"]);
    clock.advance(MINUTE);
    await outbox.sweep();
    expect((await outbox.inspect({ recipient: "A", status: ["dead"] })).messages).toMatchObject([
      { body: "a1", reason: "check_failed", error: "Error: template bug" },
      { body: "a2", reason: "check_failed" },
    ]);
  });

  it("carries on with other recipients when storage fails for one", async () => {
    const storage = memoryOutboxStorage();
    const { sentTimes } = storage;
    storage.sentTimes = async (tenant, destination, recipient, since) => {
      if (recipient === "A") throw new Error("connection reset");
      return sentTimes(tenant, destination, recipient, since);
    };
    const { outbox, slack } = setup({ storage });
    for (const recipient of ["A", "B"]) {
      await outbox.send({ destination: "slack", recipient, body: recipient, idempotencyKey: recipient });
    }
    expect(await outbox.sweep()).toMatchObject({ claimed: 2, sent: 1, errors: 1 });
    expect(slack.calls.map((c) => c.message.body)).toEqual(["B"]);
  });

  it("never merges approved emails into a digest", async () => {
    const { outbox, email, clock } = setup({ approve: async () => "yes", startQuiet: false });
    for (const n of [1, 2, 3]) {
      await outbox.send({
        destination: "email",
        recipient: "pro@example.com",
        subject: `S${n}`,
        body: `approved ${n}`,
        idempotencyKey: `e${n}`,
      });
      await outbox.dispatch();
      clock.advance(MINUTE);
    }
    expect(email.calls.map((c) => c.message.body)).toEqual(["approved 1", "approved 2", "approved 3"]);
    expect((await outbox.inspect()).messages.some((m) => m.kind === "digest")).toBe(false);
  });

  it("dead-letters a message whose approve check keeps throwing", async () => {
    const { outbox, clock, email } = setup({
      approve: async () => {
        throw new Error("approval service down");
      },
      retry: { attempts: 3, baseMs: 1_000, maxMs: 1_000 },
    });
    await outbox.send({
      destination: "email",
      recipient: "p@example.com",
      subject: "S",
      body: "B",
      idempotencyKey: "c1",
    });
    for (let i = 0; i < 5; i++) {
      await outbox.sweep();
      clock.advance(MINUTE);
    }
    expect(email.calls).toHaveLength(0);
    expect((await outbox.inspect()).messages[0]).toMatchObject({
      status: "dead",
      reason: "check_failed",
      attempts: 3,
    });
  });

  it("paces one recipient per tenant, not across tenants", async () => {
    const { outbox, slack } = setup({ tenancy: true, startQuiet: false });
    for (const tenant of ["a", "b"]) {
      await outbox.send({ tenant, destination: "slack", recipient: "C1", body: tenant, idempotencyKey: "p" });
    }
    await outbox.dispatch();
    expect(slack.calls.map((c) => c.message.body).sort()).toEqual(["a", "b"]);
  });
});

describe("quietUntil across daylight-saving changes", () => {
  const la = (start: number, end: number) => ({ timeZone: "America/Los_Angeles", start, end });

  it("ends at 3 AM when the clocks skip a 2 AM end", () => {
    // 2027-03-14 01:30 PST; 2 AM doesn't happen that night.
    expect(quietUntil(new Date("2027-03-14T09:30:00Z"), la(22, 2))?.toISOString()).toBe(
      "2027-03-14T10:00:00.000Z",
    );
  });

  it("ends at the first 1 AM when the clocks repeat it", () => {
    // 2026-11-01 00:30 PDT; 1 AM happens at 08:00Z (PDT) and again at 09:00Z (PST).
    expect(quietUntil(new Date("2026-11-01T07:30:00Z"), la(22, 1))?.toISOString()).toBe(
      "2026-11-01T08:00:00.000Z",
    );
  });

  it("ends the next morning before midnight and the same morning after it", () => {
    expect(quietUntil(new Date("2026-12-18T07:00:00Z"), la(21, 8))?.toISOString()).toBe(
      "2026-12-18T16:00:00.000Z",
    );
    expect(quietUntil(new Date("2026-12-18T11:00:00Z"), la(21, 8))?.toISOString()).toBe(
      "2026-12-18T16:00:00.000Z",
    );
    expect(quietUntil(new Date("2026-12-18T17:00:00Z"), la(21, 8))).toBeNull();
  });
});

function jsonFetch(answer: unknown, status = 200) {
  const requests: Request[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    requests.push(new Request(input, init));
    return Response.json(answer, { status });
  };
  return { fetch, requests };
}

describe("a dispatcher whose secret isn't set", () => {
  it("can be built, as at build time, and refuses at send with the setting to fix", async () => {
    const outbox = openOutbox({
      storage: memoryOutboxStorage(),
      destinations: {
        slack: slackDispatcher({ token: undefined }),
        email: resendDispatcher({ apiKey: "", from: undefined }),
        hook: webhookDispatcher({ url: undefined, secret: undefined }),
      },
      approve: async () => "pending",
    });
    for (const [destination, fields] of [
      ["slack", ["destinations.slack.token"]],
      ["email", ["destinations.email.apiKey", "destinations.email.from"]],
      ["hook", ["destinations.hook.url", "destinations.hook.secret"]],
    ] as const) {
      await expect(
        outbox.send({ destination, recipient: "r", body: "b", idempotencyKey: destination }),
      ).rejects.toMatchObject({ code: "config_error", fields });
    }
    expect((await outbox.inspect()).messages).toEqual([]);
  });
});

describe("a deploy that lost a secret", () => {
  it("keeps what was queued, asks nobody, and sends it once the secret is back", async () => {
    const storage = memoryOutboxStorage();
    const clock = new ManualClock();
    const { fetch, requests } = jsonFetch({ ok: true, ts: "1.2" });
    let asked = 0;
    const deploy = (token: string | undefined) =>
      openOutbox({
        storage,
        clock,
        destinations: { slack: slackDispatcher({ token, fetch }) },
        requiresApproval: ["slack"],
        approve: async () => {
          asked += 1;
          return "yes";
        },
      });
    await deploy("xoxb-1").send({ destination: "slack", recipient: "C1", body: "b", idempotencyKey: "1" });
    for (let i = 0; i < 10; i += 1) {
      expect(await deploy(undefined).sweep()).toMatchObject({ claimed: 1, errors: 1 });
      clock.advance(MINUTE);
    }
    expect(asked).toBe(0);
    await deploy("xoxb-1").sweep();
    expect(requests).toHaveLength(1);
    expect((await deploy("xoxb-1").inspect()).messages[0]).toMatchObject({ status: "sent", attempts: 1 });
  });
});

describe("slackDispatcher", () => {
  const message = { recipient: "C1", body: "hi", meta: null } as never;
  const input = (m = message) => ({ message: m, idempotencyKey: "k", signal: new AbortController().signal });

  it("treats a permanent Slack error as permanent and a rate limit as retryable", async () => {
    const gone = slackDispatcher({
      token: "xoxb-1",
      fetch: jsonFetch({ ok: false, error: "channel_not_found" }).fetch,
    });
    await expect(gone.send(input())).rejects.toMatchObject({ name: "PermanentDispatchError" });
    const limited = slackDispatcher({
      token: "xoxb-1",
      fetch: jsonFetch({ ok: false, error: "ratelimited" }).fetch,
    });
    const error = await limited.send(input()).catch((e: Error) => e);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).name).not.toBe("PermanentDispatchError");
  });

  it("refuses a token that can't go in a header, without echoing it", () => {
    let thrown: unknown;
    try {
      slackDispatcher({ token: "xoxb-secret\nbad" });
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(OpenInboxError);
    expect(String((thrown as Error).message)).not.toContain("xoxb-secret");
  });
});

describe("webhookDispatcher", () => {
  it("signs with Standard Webhooks headers and keeps one id across retries", async () => {
    const secret = Buffer.from("test-signing-key").toString("base64");
    const { fetch, requests } = jsonFetch({});
    const d = webhookDispatcher({
      url: "https://example.com/hook",
      secret: `whsec_${secret}`,
      fetch,
      now: () => new Date(0),
    });
    const message = {
      id: "m1",
      tenant: "default",
      destination: "hook",
      recipient: "r",
      kind: "message",
      subject: null,
      body: "b",
      meta: null,
      urgency: "normal",
      createdAt: new Date(0),
    } as never;
    const signal = new AbortController().signal;
    await d.send({ message, idempotencyKey: "k1", signal });
    await d.send({ message, idempotencyKey: "k1", signal });
    const [a, b] = requests;
    const id = a?.headers.get("webhook-id") ?? "";
    expect(b?.headers.get("webhook-id")).toBe(id);
    const body = (await a?.text()) ?? "";
    const expected = createHmac("sha256", Buffer.from(secret, "base64"))
      .update(`${id}.0.${body}`)
      .digest("base64");
    expect(a?.headers.get("webhook-signature")).toBe(`v1,${expected}`);
  });
});
