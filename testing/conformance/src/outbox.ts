import type { OutboxMessage, OutboxStorage } from "@dholliday3/open-inbox-outbox";
import { describe, expect, it } from "vitest";

const T0 = Date.parse("2026-12-17T09:00:00.123Z");
const at = (ms: number) => new Date(T0 + ms);
let counter = 0;

/** A valid outbox row for the suite; override any field. */
export function sampleMessage(over: Partial<OutboxMessage> = {}): OutboxMessage {
  counter += 1;
  return {
    id: `msg-${counter}`,
    tenant: "a",
    destination: "slack",
    recipient: "C1",
    kind: "message",
    subject: null,
    body: `body ${counter}`,
    meta: { threadTs: "1.2" },
    urgency: "normal",
    status: "queued",
    reason: null,
    error: null,
    approval: "unchecked",
    decidedBy: null,
    notBefore: null,
    attempts: 0,
    idempotencyKey: `key-${counter}`,
    inputHash: `hash-${counter}`,
    providerMessageId: null,
    sentAt: null,
    createdAt: at(counter * 1_000),
    paced: false,
    digestId: null,
    memberIds: [],
    duplicates: 0,
    claimToken: null,
    leaseUntil: null,
    ...over,
  };
}

/** The OutboxStorage contract, run against each implementation. */
export function outboxStorageConformance(
  name: string,
  make: () => OutboxStorage | Promise<OutboxStorage>,
  options: { reopen?: (s: OutboxStorage) => OutboxStorage } = {},
): void {
  const reopen = options.reopen ?? ((s: OutboxStorage) => s);
  const claimAt = (s: OutboxStorage, now: number, token: string, extra = {}) =>
    s.claim({ now: at(now), leaseUntil: at(now + 60_000), token, limit: 10, ...extra });

  describe(`OutboxStorage conformance: ${name}`, () => {
    it("round-trips every field, and a repeat key only bumps duplicates", async () => {
      const s = await make();
      const m = sampleMessage({ memberIds: ["x", "y"], notBefore: at(5), subject: "S" });
      expect(await s.insert(m)).toEqual({ inserted: true, message: m });
      const again = await s.insert({ ...m, id: "other", body: "changed" });
      expect(again.inserted).toBe(false);
      expect(again.message).toEqual({ ...m, duplicates: 1 });
      expect(await s.list({ tenant: "a" })).toEqual([{ ...m, duplicates: 1 }]);
    });

    it("keeps idempotency keys and reads per tenant", async () => {
      const s = await make();
      const a = sampleMessage({ idempotencyKey: "same" });
      const b = sampleMessage({ tenant: "b", idempotencyKey: "same" });
      expect((await s.insert(a)).inserted).toBe(true);
      expect((await s.insert(b)).inserted).toBe(true);
      expect((await s.list({ tenant: "a" })).map((m) => m.id)).toEqual([a.id]);
      expect(await s.list({ tenant: "b", ids: [a.id] })).toEqual([]);
      expect(await s.update("b", a.id, {}, { body: "x" })).toBe(false);
      expect(
        await s.claim({ now: at(1e7), leaseUntil: at(2e7), token: "t", limit: 10, tenant: "b" }),
      ).toMatchObject([{ id: b.id }]);
    });

    it("claims only due, unleased rows, oldest first, and never one row twice", async () => {
      const s = await make();
      const other = reopen(s);
      const queued = sampleMessage();
      const later = sampleMessage({ status: "held", notBefore: at(1e9) });
      const failedDue = sampleMessage({ status: "failed", notBefore: at(0) });
      const sending = sampleMessage({ status: "sending", notBefore: at(1e9) });
      const waiting = sampleMessage({ status: "waiting_approval" });
      const sent = sampleMessage({ status: "sent" });
      for (const m of [queued, later, failedDue, sending, waiting, sent]) await s.insert(m);
      const [x, y] = await Promise.all([claimAt(s, 1e7, "x"), claimAt(other, 1e7, "y")]);
      const ids = [...x, ...y].map((m) => m.id);
      expect(ids.sort()).toEqual([queued.id, failedDue.id, sending.id].sort());
      expect(new Set(ids).size).toBe(ids.length);
      const mine = x.length > 0 ? x : y;
      expect(mine.map((m) => m.id)).toEqual(
        [queued, failedDue, sending].filter((m) => mine.some((c) => c.id === m.id)).map((m) => m.id),
      );
      expect(await claimAt(s, 1e7 + 1_000, "z")).toEqual([]);
      expect((await claimAt(s, 1e7 + 61_000, "z")).length).toBe(3);
    });

    it("claims an ask whose claim ran out, and never one a person is still to answer", async () => {
      const s = await make();
      const asking = { status: "waiting_approval" as const, approval: "pending" as const };
      const crashed = sampleMessage({ ...asking, claimToken: "dead", leaseUntil: at(5_000) });
      const parked = sampleMessage(asking);
      for (const m of [crashed, parked]) await s.insert(m);
      expect(await claimAt(s, 4_999, "x")).toEqual([]);
      expect(await claimAt(s, 5_000, "x")).toEqual([{ ...crashed, claimToken: "x", leaseUntil: at(65_000) }]);
    });

    it("claims by id", async () => {
      const s = await make();
      const one = sampleMessage();
      const two = sampleMessage();
      await s.insert(one);
      await s.insert(two);
      expect((await claimAt(s, 1e7, "t", { tenant: "a", ids: [two.id] })).map((m) => m.id)).toEqual([two.id]);
    });

    it("claims by id within the tenant only, and refuses ids without a tenant", async () => {
      const s = await make();
      await s.insert(sampleMessage({ id: "same" }));
      await s.insert(sampleMessage({ id: "same", tenant: "b" }));
      expect((await claimAt(s, 1e7, "t", { tenant: "b", ids: ["same"] })).map((m) => m.tenant)).toEqual([
        "b",
      ]);
      await expect(claimAt(s, 1e7, "t", { ids: ["same"] })).rejects.toThrow();
    });

    it("won't merge a digest whose member is in another tenant", async () => {
      const s = await make();
      const mine = sampleMessage({ status: "held" });
      const theirs = sampleMessage({ status: "held", tenant: "b" });
      await s.insert(mine);
      await s.insert(theirs);
      await claimAt(s, 1e7, "tok");
      const digest = sampleMessage({
        kind: "digest",
        memberIds: [mine.id, theirs.id],
        idempotencyKey: "digest:x",
      });
      expect(await s.mergeDigest(digest, [mine.id, theirs.id], "tok")).toBe(false);
      expect((await s.list({ tenant: "b" }))[0]?.status).toBe("held");
    });

    it("updates only when every expectation matches", async () => {
      const s = await make();
      const m = sampleMessage();
      await s.insert(m);
      await claimAt(s, 1e7, "tok");
      expect(await s.update("a", m.id, { claimToken: "other" }, { status: "sent" })).toBe(false);
      expect(await s.update("a", m.id, { claimToken: null }, { status: "sent" })).toBe(false);
      expect(await s.update("a", m.id, { claimToken: "tok", status: "held" }, { status: "sent" })).toBe(
        false,
      );
      expect(await s.update("a", m.id, { claimToken: "tok", attempts: 1 }, { status: "sent" })).toBe(false);
      expect(await s.update("a", m.id, { status: ["held", "sending"] }, { status: "sent" })).toBe(false);
      expect(await s.update("a", m.id, { status: ["held", "queued"], approval: "yes" }, { body: "x" })).toBe(
        false,
      );
      expect(await s.update("a", m.id, { status: ["held", "queued"], approval: "unchecked" }, {})).toBe(true);
      const patch = {
        status: "sending" as const,
        attempts: 1,
        meta: undefined,
        notBefore: at(7),
        leaseUntil: null,
      };
      expect(await s.update("a", m.id, { claimToken: "tok", status: "queued", attempts: 0 }, patch)).toBe(
        true,
      );
      const [row] = await s.list({ tenant: "a", ids: [m.id] });
      expect(row).toMatchObject({
        status: "sending",
        attempts: 1,
        notBefore: at(7),
        leaseUntil: null,
        meta: m.meta,
      });
      expect(await s.update("a", m.id, { status: "sending", attempts: 1 }, { claimToken: null })).toBe(true);
      expect(await s.update("a", m.id, { claimToken: null }, {})).toBe(true);
    });

    it("merges a digest atomically, only while every member is still claimed", async () => {
      const s = await make();
      const members = [sampleMessage({ status: "held" }), sampleMessage({ status: "held" })];
      for (const m of members) await s.insert(m);
      await claimAt(s, 1e7, "tok");
      const ids = members.map((m) => m.id);
      const digest = sampleMessage({ kind: "digest", memberIds: ids, idempotencyKey: "digest:1" });
      expect(await s.mergeDigest(digest, ids, "other")).toBe(false);
      expect(await s.list({ tenant: "a", ids: [digest.id] })).toEqual([]);
      expect(await s.mergeDigest(digest, ids, "tok")).toBe(true);
      expect(await s.mergeDigest({ ...digest, id: "again" }, ids, "tok")).toBe(false);
      const rows = await s.list({ tenant: "a" });
      expect(rows.filter((r) => r.status === "merged").map((r) => r.digestId)).toEqual([
        digest.id,
        digest.id,
      ]);
      expect(rows.find((r) => r.id === digest.id)).toEqual(digest);
    });

    it("reports send times per recipient", async () => {
      const s = await make();
      await s.insert(sampleMessage({ status: "sent", sentAt: at(10) }));
      await s.insert(sampleMessage({ status: "sent", sentAt: at(30) }));
      await s.insert(sampleMessage({ status: "sent", sentAt: at(20), recipient: "C2" }));
      await s.insert(sampleMessage({ status: "failed", sentAt: null }));
      expect(await s.sentTimes("a", "slack", "C1", at(15))).toEqual([at(30)]);
      expect(await s.firstSentAt("a", "slack", "C1")).toEqual(at(10));
      expect(await s.firstSentAt("b", "slack", "C1")).toBeNull();
    });

    it("lets one caller hold a recipient lock at a time", async () => {
      const s = await make();
      const other = reopen(s);
      let release = () => {};
      const holding = s.withRecipientLock("a", "slack", "C1", () => new Promise<void>((r) => (release = r)));
      await new Promise((r) => setTimeout(r, 20));
      expect(await other.withRecipientLock("a", "slack", "C1", async () => 1)).toEqual({ acquired: false });
      expect(await other.withRecipientLock("b", "slack", "C1", async () => 2)).toEqual({
        acquired: true,
        value: 2,
      });
      release();
      await holding;
      expect(await other.withRecipientLock("a", "slack", "C1", async () => 3)).toEqual({
        acquired: true,
        value: 3,
      });
    });

    it("lists with filters, and the newest within a limit", async () => {
      const s = await make();
      const rows = [
        sampleMessage(),
        sampleMessage(),
        sampleMessage({ status: "held" }),
        sampleMessage({ destination: "email", recipient: "x@example.com" }),
      ];
      for (const m of rows) await s.insert(m);
      expect((await s.list({ tenant: "a", status: ["held"] })).map((m) => m.id)).toEqual([rows[2]?.id]);
      expect((await s.list({ tenant: "a", destination: "email" })).map((m) => m.id)).toEqual([rows[3]?.id]);
      expect((await s.list({ tenant: "a", recipient: "C1", limit: 2 })).map((m) => m.id)).toEqual([
        rows[1]?.id,
        rows[2]?.id,
      ]);
    });
  });
}
