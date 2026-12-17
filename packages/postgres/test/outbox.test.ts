import type { Clock } from "@open-inbox/core";
import { type Dispatcher, type DispatchInput, openOutbox, providerKey } from "@open-inbox/outbox";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { postgresOutbox } from "../src/index.js";
import { databaseUrl, freshSchema, pool } from "./helpers.js";

class Clock0 implements Clock {
  time = Date.parse("2026-12-17T18:00:00Z");
  now() {
    return new Date(this.time);
  }
  setTimer() {
    return () => {};
  }
}

/** Dedupes on the idempotency key the way Resend says it does, and can hang after accepting. */
function fakeProvider() {
  const accepted = new Map<string, string>();
  const calls: DispatchInput[] = [];
  let hang = false;
  const dispatcher: Dispatcher = {
    kind: "email",
    async send(input) {
      calls.push(input);
      await new Promise((r) => setTimeout(r, 5));
      const id = accepted.get(input.idempotencyKey) ?? `re_${accepted.size + 1}`;
      accepted.set(input.idempotencyKey, id);
      if (hang) await new Promise(() => {});
      return { providerMessageId: id };
    },
  };
  return {
    dispatcher,
    calls,
    accepted,
    hang(on: boolean) {
      hang = on;
    },
  };
}

describe.skipIf(!databaseUrl)("postgres outbox end to end", () => {
  it("sends each message once when two processes sweep at the same time", async () => {
    const schema = await freshSchema(pool());
    const clock = new Clock0();
    const provider = fakeProvider();
    const open = () =>
      openOutbox({
        storage: postgresOutbox(pool(), { schema }),
        destinations: { slack: { ...provider.dispatcher, kind: "slack" } },
        pacing: false,
        startQuiet: false,
        clock,
      });
    const [a, b] = [open(), open()];
    for (let n = 0; n < 20; n++) {
      await a.send({ destination: "slack", recipient: `C${n % 4}`, body: `m${n}`, idempotencyKey: `k${n}` });
    }
    await Promise.all([a.sweep(), b.sweep(), a.sweep(), b.sweep()]);
    expect(provider.calls).toHaveLength(20);
    expect(new Set(provider.calls.map((c) => c.idempotencyKey)).size).toBe(20);
    expect((await a.inspect()).messages.every((m) => m.status === "sent")).toBe(true);
  });

  it("sends no duplicate when a process dies after the provider accepted", async () => {
    const schema = await freshSchema(pool());
    const clock = new Clock0();
    const provider = fakeProvider();
    // Not in the helpers' list: this pool's process "dies" and is never ended cleanly.
    const deadPool = new pg.Pool({ connectionString: databaseUrl, max: 4, application_name: "oi-dies" });
    deadPool.on("error", () => {});
    const open = (db = pool()) =>
      openOutbox({
        storage: postgresOutbox(db, { schema }),
        destinations: { email: provider.dispatcher },
        approve: async () => "yes",
        clock,
      });
    const first = open(deadPool);
    const sent = await first.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "Done",
      body: "Fixed",
      idempotencyKey: "fix-1",
    });
    provider.hang(true);
    void first.dispatch().catch(() => {});
    await new Promise((r) => setTimeout(r, 100));
    expect(provider.accepted.size).toBe(1);
    // The process dies: its connections, and the recipient lock they hold, go away.
    provider.hang(false);
    await pool().query(
      "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'oi-dies'",
    );

    const second = open();
    expect((await second.sweep()).claimed).toBe(0);
    clock.time += 2 * 60_000;
    await second.sweep();
    const [message] = (await second.inspect()).messages;
    expect(message).toMatchObject({ status: "sent", attempts: 2, providerMessageId: "re_1" });
    expect(provider.accepted.size).toBe(1);
    expect(provider.calls.map((c) => c.idempotencyKey)).toEqual([providerKey(sent), providerKey(sent)]);
  });

  it("waits for a yes, then sends once", async () => {
    const schema = await freshSchema(pool());
    const provider = fakeProvider();
    const outbox = openOutbox({
      storage: postgresOutbox(pool(), { schema }),
      destinations: { email: provider.dispatcher },
      approve: async () => "pending",
      clock: new Clock0(),
    });
    const m = await outbox.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "S",
      body: "B",
      idempotencyKey: "a1",
    });
    await outbox.sweep();
    expect(provider.calls).toHaveLength(0);
    expect(await outbox.decide({ id: m.id, answer: "yes", by: "daniel" })).toMatchObject({ status: "sent" });
    expect(await outbox.decide({ id: m.id, answer: "yes" })).toBeNull();
    await outbox.sweep();
    expect(provider.calls).toHaveLength(1);
  });

  it("merges over-pace messages into one digest", async () => {
    const schema = await freshSchema(pool());
    const clock = new Clock0();
    const provider = fakeProvider();
    const outbox = openOutbox({
      storage: postgresOutbox(pool(), { schema }),
      destinations: { slack: { ...provider.dispatcher, kind: "slack" } },
      startQuiet: false,
      clock,
    });
    for (const n of [1, 2, 3]) {
      await outbox.send({ destination: "slack", recipient: "C1", body: `u${n}`, idempotencyKey: `u${n}` });
      await outbox.dispatch();
      clock.time += 60_000;
    }
    clock.time += 60 * 60_000;
    await outbox.sweep();
    expect(provider.calls.map((c) => c.message.body)).toEqual(["u1", "u2\n\nu3"]);
    const { messages } = await outbox.inspect();
    expect(messages.filter((m) => m.status === "merged")).toHaveLength(2);
  });
});
