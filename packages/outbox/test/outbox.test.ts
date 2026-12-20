import { OpenInboxError, Refusal } from "@dholliday3/open-inbox-core";
import { describe, expect, it } from "vitest";
import {
  memoryOutboxStorage,
  type OutboxOptions,
  type OutboxStorage,
  openOutbox,
  providerKey,
  resendDispatcher,
} from "../src/index.js";
import { HOUR, ManualClock, MINUTE, recorder } from "./helpers.js";

function setup(extra: Partial<OutboxOptions> = {}) {
  const clock = new ManualClock();
  const slack = recorder("slack");
  const email = recorder("email");
  const storage = memoryOutboxStorage();
  const outbox = openOutbox({
    storage,
    destinations: { slack: slack.dispatcher, email: email.dispatcher },
    approve: async () => "pending",
    clock,
    ...extra,
  });
  return { clock, slack, email, storage, outbox };
}

/** A fake Resend: dedupes on Idempotency-Key as its docs say, and can stop answering once it has accepted. */
function fakeResend() {
  const emails: Array<{ key: string | null; to: string[] }> = [];
  const byKey = new Map<string, string>();
  const requests: Request[] = [];
  let hangAfterAccept = false;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    requests.push(request.clone());
    const key = request.headers.get("idempotency-key");
    let id = key ? byKey.get(key) : undefined;
    if (!id) {
      const body = (await request.json()) as { to: string[] };
      id = `re_${emails.length + 1}`;
      emails.push({ key, to: body.to });
      if (key) byKey.set(key, id);
    }
    if (hangAfterAccept) return new Promise<Response>(() => {});
    return Response.json({ id });
  };
  return {
    fetch,
    emails,
    requests,
    hang(on: boolean) {
      hangAfterAccept = on;
    },
  };
}

describe("outbox", () => {
  it("a sweep that finds a recipient busy waits for it, so a message queued mid-send isn't left for the next sweep", async () => {
    const storage = memoryOutboxStorage();
    const sent: string[] = [];
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const dispatcher = {
      kind: "slack",
      async send(input: { message: { body: string } }) {
        if (input.message.body === "first") await gate;
        sent.push(input.message.body);
        return { providerMessageId: `p-${sent.length}` };
      },
    };
    const open = () =>
      openOutbox({ storage, destinations: { slack: dispatcher }, pacing: false, startQuiet: false });
    const [a, b] = [open(), open()];
    await a.send({ destination: "slack", recipient: "C1", body: "first", idempotencyKey: "k1" });
    const sweepA = a.sweep();
    await new Promise((r) => setTimeout(r, 20));
    await b.send({ destination: "slack", recipient: "C1", body: "second", idempotencyKey: "k2" });
    const sweepB = b.sweep();
    setTimeout(release, 150);
    await Promise.all([sweepA, sweepB]);
    expect(sent).toEqual(["first", "second"]);
  });

  it("sends a message to an approval destination once, only after a yes", async () => {
    const { outbox, email, clock } = setup();
    const message = await outbox.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "Your invoice",
      body: "Hi",
      idempotencyKey: "invoice-1",
    });
    await outbox.dispatch();
    expect((await outbox.inspect()).messages[0]).toMatchObject({
      status: "waiting_approval",
      approval: "pending",
    });
    clock.advance(HOUR);
    await outbox.sweep();
    expect(email.calls).toHaveLength(0);

    const decided = await outbox.decide({ id: message.id, answer: "yes", by: "daniel" });
    expect(decided).toMatchObject({ status: "sent", approval: "yes", decidedBy: "daniel" });
    expect(await outbox.decide({ id: message.id, answer: "yes" })).toBeNull();
    clock.advance(HOUR);
    await outbox.sweep();
    expect(email.calls).toHaveLength(1);
  });

  it("never sends a message that gets a no", async () => {
    const answers = ["no", "pending"] as const;
    let n = 0;
    const { outbox, email, clock } = setup({ approve: async () => answers[n++] ?? "pending" });
    await outbox.send({
      destination: "email",
      recipient: "a@example.com",
      subject: "s",
      body: "b",
      idempotencyKey: "k1",
    });
    const later = await outbox.send({
      destination: "email",
      recipient: "b@example.com",
      subject: "s",
      body: "b",
      idempotencyKey: "k2",
    });
    await outbox.dispatch();
    await outbox.decide({ id: later.id, answer: "no" });
    clock.advance(24 * HOUR);
    await outbox.sweep();
    expect(email.calls).toHaveLength(0);
    expect((await outbox.inspect()).messages.map((m) => m.status)).toEqual(["declined", "declined"]);
  });

  it("holds a message in quiet hours until they end, in the recipient's time zone", async () => {
    const { outbox, slack, clock } = setup({
      quietHours: [{ recipient: "C1", timeZone: "America/Los_Angeles", start: 21, end: 8 }],
    });
    clock.advance(Date.parse("2026-12-18T05:30:00Z") - clock.now().getTime());
    await outbox.send({ destination: "slack", recipient: "C1", body: "nightly", idempotencyKey: "n1" });
    await outbox.dispatch();
    const [held] = (await outbox.inspect()).messages;
    expect(held).toMatchObject({ status: "held", reason: "quiet_hours" });
    expect(held?.notBefore?.toISOString()).toBe("2026-12-18T16:00:00.000Z");

    clock.advance(Date.parse("2026-12-18T15:59:00Z") - clock.now().getTime());
    await outbox.sweep();
    expect(slack.calls).toHaveLength(0);
    clock.advance(MINUTE);
    await outbox.sweep();
    expect(slack.calls).toHaveLength(1);
  });

  it("merges over-pace messages to one recipient into one digest", async () => {
    const { outbox, slack, clock } = setup({ startQuiet: false });
    await outbox.send({ destination: "slack", recipient: "C1", body: "first", idempotencyKey: "m1" });
    await outbox.dispatch();
    for (const n of [2, 3, 4]) {
      clock.advance(MINUTE);
      await outbox.send({
        destination: "slack",
        recipient: "C1",
        body: `update ${n}`,
        idempotencyKey: `m${n}`,
      });
      await outbox.dispatch();
    }
    const held = (await outbox.inspect({ status: ["held"] })).messages;
    expect(held.map((m) => m.reason)).toEqual(["pacing", "pacing", "pacing"]);
    expect(new Set(held.map((m) => m.notBefore?.getTime())).size).toBe(1);

    clock.advance(HOUR);
    await outbox.sweep();
    expect(slack.calls.map((c) => c.message.body)).toEqual(["first", "update 2\n\nupdate 3\n\nupdate 4"]);
    const { messages } = await outbox.inspect();
    const digest = messages.find((m) => m.kind === "digest");
    expect(digest).toMatchObject({ status: "sent", memberIds: held.map((m) => m.id) });
    expect(messages.filter((m) => m.status === "merged").map((m) => m.digestId)).toEqual([
      digest?.id,
      digest?.id,
      digest?.id,
    ]);
  });

  it("sends no duplicate when the process dies after the provider accepted", async () => {
    const storage = memoryOutboxStorage();
    const clock = new ManualClock();
    const resend = fakeResend();
    const make = (s: OutboxStorage = storage) =>
      openOutbox({
        storage: s,
        destinations: {
          email: resendDispatcher({ apiKey: "re_test", from: "agent@example.com", fetch: resend.fetch }),
        },
        approve: async () => "yes",
        clock,
      });
    const first = make();
    await first.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "Done",
      body: "Fixed",
      idempotencyKey: "fix-1",
    });
    resend.hang(true);
    void first.dispatch();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(resend.emails).toHaveLength(1);
    expect((await first.inspect()).messages[0]?.status).toBe("sending");

    resend.hang(false);
    // A dead process's recipient lock goes with its database session.
    const second = make({
      ...storage,
      withRecipientLock: async (_t, _d, _r, fn) => ({ acquired: true, value: await fn() }),
    });
    expect((await second.sweep()).claimed).toBe(0);
    clock.advance(2 * MINUTE);
    await second.sweep();
    const [message] = (await second.inspect()).messages;
    expect(message).toMatchObject({ status: "sent", attempts: 2, providerMessageId: "re_1" });
    expect(resend.emails).toHaveLength(1);
    const key = providerKey({ tenant: "default", idempotencyKey: "fix-1" });
    expect(resend.requests.map((r) => r.headers.get("idempotency-key"))).toEqual([key, key]);
  });

  it("enqueues a repeated send with the same idempotency key once", async () => {
    const { outbox, slack } = setup();
    const a = await outbox.send({
      destination: "slack",
      recipient: "C1",
      body: "hi",
      idempotencyKey: "same",
    });
    const b = await outbox.send({
      destination: "slack",
      recipient: "C1",
      body: "hi",
      idempotencyKey: "same",
    });
    expect(b.id).toBe(a.id);
    await outbox.sweep();
    expect(slack.calls).toHaveLength(1);
    expect((await outbox.inspect()).messages).toMatchObject([{ duplicates: 1, body: "hi" }]);
  });

  it("records a beforeSend refusal and sends nothing", async () => {
    const { outbox, slack } = setup({
      beforeSend: (m) =>
        m.body.includes("card")
          ? new Refusal("not_allowed", "Card numbers never leave.")
          : { ...m, body: m.body.trim() },
    });
    await outbox.send({
      destination: "slack",
      recipient: "C1",
      body: "my card is 4242",
      idempotencyKey: "r1",
    });
    await outbox.sweep();
    expect(slack.calls).toHaveLength(0);
    expect((await outbox.inspect()).messages[0]).toMatchObject({
      status: "refused",
      reason: "not_allowed",
      error: "Card numbers never leave.",
    });
  });

  it("holds a new recipient over its start-quiet budget for a day", async () => {
    const { outbox, slack, clock } = setup({ pacing: false, startQuiet: { perDay: 2, days: 14 } });
    for (const n of [1, 2, 3]) {
      await outbox.send({ destination: "slack", recipient: "C1", body: `m${n}`, idempotencyKey: `q${n}` });
      await outbox.sweep();
      clock.advance(MINUTE);
    }
    expect(slack.calls).toHaveLength(2);
    const [, , third] = (await outbox.inspect()).messages;
    const firstSent = (await outbox.inspect()).messages[0]?.sentAt?.getTime() ?? 0;
    expect(third).toMatchObject({ status: "held", reason: "start_quiet" });
    expect(third?.notBefore?.getTime()).toBe(firstSent + 24 * HOUR);
    clock.advance(24 * HOUR);
    await outbox.sweep();
    expect(slack.calls).toHaveLength(3);
  });

  it("retries a failing dispatch with backoff, then dead-letters it", async () => {
    let calls = 0;
    const { outbox, clock } = setup({
      destinations: {
        slack: {
          kind: "slack",
          async send() {
            calls += 1;
            throw new Error("socket hang up");
          },
        },
      },
      approve: undefined,
      retry: { attempts: 3, baseMs: 1_000, maxMs: 60_000 },
    });
    await outbox.send({ destination: "slack", recipient: "C1", body: "x", idempotencyKey: "d1" });
    for (let i = 0; i < 5; i++) {
      await outbox.sweep();
      clock.advance(MINUTE);
    }
    expect(calls).toBe(3);
    expect((await outbox.inspect()).messages[0]).toMatchObject({
      status: "dead",
      reason: "retries_exhausted",
      attempts: 3,
    });
  });

  it("gives one options error naming every bad field", () => {
    let error: unknown;
    try {
      openOutbox({
        storage: {} as never,
        destinations: {
          email: { kind: "email", send: async () => ({ providerMessageId: "x" }) },
          bad: {} as never,
        },
        quietHours: [{ timeZone: "Mars/Olympus", start: 25, end: 8, destination: "nowhere" }],
        pacing: { messages: 0 } as never,
        startQuiet: { perDay: 5, days: -1 },
        retry: { attempts: 0 },
        pacingMs: 900_000,
      } as never);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OpenInboxError);
    expect((error as OpenInboxError).fields).toEqual([
      "storage",
      "destinations.bad",
      "approve",
      "quietHours[0].timeZone",
      "quietHours[0].start",
      "quietHours[0].destination",
      "pacing.messages",
      "pacing.perMs",
      "startQuiet.days",
      "retry.attempts",
      "pacingMs",
    ]);
  });

  it("keeps tenants apart", async () => {
    const { outbox, slack } = setup({ tenancy: true });
    const a = await outbox.send({
      tenant: "a",
      destination: "slack",
      recipient: "C1",
      body: "for a",
      idempotencyKey: "k",
    });
    await outbox.send({
      tenant: "b",
      destination: "slack",
      recipient: "C1",
      body: "for b",
      idempotencyKey: "k",
    });
    expect((await outbox.inspect({ tenant: "a" })).messages.map((m) => m.body)).toEqual(["for a"]);
    expect((await outbox.inspect({ tenant: "b", ids: [a.id] })).messages).toEqual([]);
    await expect(outbox.inspect()).rejects.toThrow(OpenInboxError);
    await outbox.sweep();
    const keys = slack.calls.map((c) => c.idempotencyKey);
    expect(new Set(keys).size).toBe(2);
    expect(keys.sort()).toEqual(
      [
        providerKey({ tenant: "a", idempotencyKey: "k" }),
        providerKey({ tenant: "b", idempotencyKey: "k" }),
      ].sort(),
    );
  });
});

describe("resendDispatcher", () => {
  it("sends the idempotency key and keeps the API key in the Authorization header only", async () => {
    const resend = fakeResend();
    const dispatcher = resendDispatcher({
      apiKey: "re_secret_123",
      from: "agent@example.com",
      fetch: resend.fetch,
    });
    const { outbox } = setup({ destinations: { email: dispatcher }, approve: async () => "yes" });
    const message = await outbox.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "Hello",
      body: "Body",
      idempotencyKey: "welcome-1",
    });
    await outbox.sweep();
    const [request] = resend.requests;
    expect(request?.url).toBe("https://api.resend.com/emails");
    expect(request?.headers.get("idempotency-key")).toBe(providerKey(message));
    expect(request?.headers.get("authorization")).toBe("Bearer re_secret_123");
    const body = (await request?.text()) ?? "";
    expect(body).not.toContain("re_secret_123");
    expect(JSON.parse(body)).toMatchObject({
      from: "agent@example.com",
      to: ["pro@example.com"],
      subject: "Hello",
    });
  });
});
