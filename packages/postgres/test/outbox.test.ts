import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { type Clock, Refusal } from "@dholliday3/open-inbox-core";
import { type Dispatcher, type DispatchInput, openOutbox, providerKey } from "@dholliday3/open-inbox-outbox";
import { describe, expect, it } from "vitest";
import { postgresOutbox } from "../src/index.js";

const LEASE = 300;

import { databaseUrl, freshSchema, pool } from "./helpers.js";

class Clock0 implements Clock {
  time = Date.now();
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

  it("isn't blocked at a recipient by a digest that Postgres can't store", async () => {
    const schema = await freshSchema(pool());
    const clock = new Clock0();
    const outbox = openOutbox({
      storage: postgresOutbox(pool(), { schema }),
      destinations: { slack: { ...fakeProvider().dispatcher, kind: "slack" } },
      startQuiet: false,
      retry: { attempts: 1 },
      clock,
      formatDigest: () => ({ body: "digest", subject: null, meta: { from: "\u0000" } }),
    });
    for (const body of ["a", "b", "c"]) {
      await outbox.send({ destination: "slack", recipient: "C1", body, idempotencyKey: body });
    }
    await outbox.sweep();
    clock.time += 2 * 3_600_000;
    await outbox.sweep();
    expect((await outbox.inspect()).messages.map((m) => [m.body, m.status, m.reason])).toEqual([
      ["a", "sent", null],
      ["b", "dead", "check_failed"],
      ["c", "dead", "check_failed"],
    ]);
  });

  it("sends no duplicate when a process dies after the provider accepted", async () => {
    const schema = await freshSchema(pool());
    const clock = new Clock0();
    const provider = fakeProvider();
    const outbox = openOutbox({
      storage: postgresOutbox(pool(), { schema, lockLeaseMs: LEASE }),
      destinations: { email: provider.dispatcher },
      approve: async () => "yes",
      clock,
    });
    const sent = await outbox.send({
      destination: "email",
      recipient: "pro@example.com",
      subject: "Done",
      body: "Fixed",
      idempotencyKey: "fix-1",
    });
    const child = spawn(
      process.execPath,
      [
        "--conditions=open-inbox-source",
        fileURLToPath(new URL("./outbox-child.ts", import.meta.url)),
        databaseUrl as string,
        schema,
        String(LEASE),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    const key = await new Promise<string>((resolve, reject) => {
      let out = "";
      child.stdout.on("data", (chunk) => {
        out += String(chunk);
        const match = /accepted (\S+)\n/.exec(out);
        if (match?.[1]) resolve(match[1]);
      });
      child.on("exit", (code) =>
        reject(new Error(`outbox process exited (${code}) before sending: ${stderr}`)),
      );
    });
    provider.accepted.set(key, "re_1");
    expect((await outbox.inspect()).messages[0]?.status).toBe("sending");
    child.kill("SIGKILL");
    await once(child, "exit");

    expect((await outbox.sweep()).claimed).toBe(0);
    clock.time += 2 * 60_000;
    // The dead process's recipient lock lapses by the database's clock.
    await new Promise((r) => setTimeout(r, LEASE + 100));
    await outbox.sweep();
    const [message] = (await outbox.inspect()).messages;
    expect(message).toMatchObject({ status: "sent", attempts: 2, providerMessageId: "re_1" });
    expect(provider.accepted.size).toBe(1);
    expect(key).toBe(providerKey(sent));
    expect(provider.calls.map((c) => c.idempotencyKey)).toEqual([providerKey(sent)]);
  });

  it("paces each recipient when two processes sweep at the same time", async () => {
    const schema = await freshSchema(pool());
    const clock = new Clock0();
    const provider = fakeProvider();
    const open = () =>
      openOutbox({
        storage: postgresOutbox(pool(), { schema }),
        destinations: { slack: { ...provider.dispatcher, kind: "slack" } },
        startQuiet: false,
        clock,
      });
    const [a, b] = [open(), open()];
    for (let n = 0; n < 12; n++) {
      await a.send({ destination: "slack", recipient: `C${n % 3}`, body: `m${n}`, idempotencyKey: `k${n}` });
    }
    await Promise.all([a.sweep(), b.sweep(), a.sweep(), b.sweep()]);
    const perRecipient = new Map<string, number>();
    for (const c of provider.calls)
      perRecipient.set(c.message.recipient, (perRecipient.get(c.message.recipient) ?? 0) + 1);
    expect([...perRecipient.values()]).toEqual([1, 1, 1]);
    const held = (await a.inspect({ status: ["held"] })).messages;
    expect(held).toHaveLength(9);
  });

  it("doesn't hang when dispatches outnumber the pool's connections", async () => {
    const schema = await freshSchema(pool());
    const provider = fakeProvider();
    const outbox = openOutbox({
      storage: postgresOutbox(pool(2), { schema }),
      destinations: { slack: { ...provider.dispatcher, kind: "slack" } },
      pacing: false,
      startQuiet: false,
      clock: new Clock0(),
    });
    const sent = [];
    for (let n = 0; n < 6; n++) {
      sent.push(
        await outbox.send({ destination: "slack", recipient: `C${n}`, body: "x", idempotencyKey: `p${n}` }),
      );
    }
    await Promise.all(sent.map((m) => outbox.dispatch({ ids: [m.id] })));
    expect(provider.calls).toHaveLength(6);
  });

  it("keeps a recipient lock held past its lease while it renews", async () => {
    const schema = await freshSchema(pool());
    const [a, b] = [
      postgresOutbox(pool(), { schema, lockLeaseMs: LEASE }),
      postgresOutbox(pool(), { schema, lockLeaseMs: LEASE }),
    ];
    let release = () => {};
    const holding = a.withRecipientLock("a", "slack", "C1", () => new Promise<void>((r) => (release = r)));
    await new Promise((r) => setTimeout(r, LEASE * 3));
    expect(await b.withRecipientLock("a", "slack", "C1", async () => 1)).toEqual({ acquired: false });
    release();
    await holding;
    expect(await b.withRecipientLock("a", "slack", "C1", async () => 2)).toEqual({
      acquired: true,
      value: 2,
    });
  });

  it("refuses a field with a NUL character before it reaches Postgres", async () => {
    const schema = await freshSchema(pool());
    const outbox = openOutbox({
      storage: postgresOutbox(pool(), { schema }),
      destinations: { slack: { ...fakeProvider().dispatcher, kind: "slack" } },
      clock: new Clock0(),
    });
    await expect(
      outbox.send({ destination: "slack", recipient: "C1", body: "a\u0000b", idempotencyKey: "n" }),
    ).rejects.toThrow(Refusal);
    await expect(
      outbox.send({
        destination: "slack",
        recipient: "C1",
        body: "ok",
        meta: { x: "\u0000" },
        idempotencyKey: "n",
      }),
    ).rejects.toThrow(Refusal);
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
