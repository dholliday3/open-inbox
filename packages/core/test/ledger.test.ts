import { describe, expect, it } from "vitest";
import { incoming, ManualClock, request, testPack } from "../../../testing/conformance/src/helpers.js";
import { callbackRuntime, type InboxOptions, memoryStorage, openInbox } from "../src/index.js";

function make(extra: Partial<InboxOptions> = {}) {
  return openInbox({
    storage: memoryStorage(),
    sources: [testPack()],
    runtime: callbackRuntime(async () => {}),
    production: true,
    clock: new ManualClock(),
    autoDrain: false,
    ...extra,
  });
}

describe("ledger and rules", () => {
  it("records a duplicate once and reports it as a duplicate", async () => {
    const inbox = make();
    const first = await inbox.handle(request([{ id: "evt-1" }]), { source: "test" });
    const again = await inbox.handle(request([{ id: "evt-1" }]), { source: "test" });
    expect(await first.json()).toEqual({ accepted: 1, duplicates: 0 });
    expect(await again.json()).toEqual({ accepted: 0, duplicates: 1 });
    const { events } = await inbox.inspect();
    expect(events).toHaveLength(1);
    expect(events[0]?.duplicates).toBe(1);
  });

  it("records the rule that dropped an event", async () => {
    const inbox = make({
      rules: [
        { name: "ignore-bots", match: { actor: { isBot: true } }, then: "drop" },
        { name: "issues", match: { type: "issue.*" }, then: "deliver" },
      ],
    });
    await inbox.ingest(incoming("evt-1", { actor: { isBot: true }, type: "issue.updated" }), {
      source: "test",
    });
    await inbox.ingest(incoming("evt-2", { type: "issue.updated" }), { source: "test" });
    await inbox.ingest(incoming("evt-3", { type: "comment.created" }), { source: "test" });
    await inbox.process();
    const byId = Object.fromEntries((await inbox.inspect()).events.map((e) => [e.sourceEventId, e]));
    expect(byId["evt-1"]).toMatchObject({ status: "dropped", rule: "ignore-bots" });
    expect(byId["evt-2"]).toMatchObject({ status: "pending", rule: "issues" });
    expect(byId["evt-3"]).toMatchObject({ status: "kept", rule: null, reason: "default_action" });
  });

  it("never shows one tenant's events to another", async () => {
    const storage = memoryStorage();
    const inbox = make({
      storage,
      tenancy: { from: (req) => req.headers.get("x-tenant") ?? undefined },
    });
    await inbox.handle(request([{ id: "evt-1" }], { headers: { "x-tenant": "a" } }), { source: "test" });
    await inbox.handle(request([{ id: "evt-1" }], { headers: { "x-tenant": "b" } }), { source: "test" });
    const a = await inbox.inspect({ tenant: "a" });
    const b = await inbox.inspect({ tenant: "b" });
    expect(a.events.map((e) => e.tenant)).toEqual(["a"]);
    expect(b.events.map((e) => e.tenant)).toEqual(["b"]);
    expect(
      await storage.getEvents(
        "b",
        a.events.map((e) => e.id),
      ),
    ).toEqual([]);
    const none = await inbox.handle(request([{ id: "evt-2" }]), { source: "test" });
    expect(none.status).toBe(403);
  });

  it("inspect shows the newest events within the limit, each with its batch", async () => {
    const inbox = make({ defaultAction: "deliver" });
    for (let i = 0; i < 130; i += 1) {
      await inbox.ingest(
        incoming(`e${i}`, { subject: `S-${i}`, urgency: "high", occurredAt: new Date(i * 1_000) }),
        { source: "test" },
      );
    }
    await inbox.process({ limit: 200 });
    await inbox.sweep({ limit: 200 });
    const { events, batches } = await inbox.inspect({ limit: 120 });
    expect([events.length, events[0]?.sourceEventId, events.at(-1)?.sourceEventId]).toEqual([
      120,
      "e10",
      "e129",
    ]);
    expect(new Set(batches.map((b) => b.id))).toEqual(new Set(events.map((e) => e.batchId)));
  });

  it("marks an older version of a subject stale", async () => {
    const inbox = make({ defaultAction: "deliver" });
    await inbox.ingest(incoming("new", { subject: "ENG-1", subjectVersion: "2026-12-17T08:00:00.000Z" }), {
      source: "test",
    });
    await inbox.process();
    await inbox.ingest(incoming("old", { subject: "ENG-1", subjectVersion: "2026-12-17T07:00:00.000Z" }), {
      source: "test",
    });
    await inbox.process();
    const byId = Object.fromEntries((await inbox.inspect()).events.map((e) => [e.sourceEventId, e]));
    expect(byId.new?.status).toBe("pending");
    expect(byId.old).toMatchObject({ status: "stale", reason: "older_version" });
  });
});

describe("refusals", () => {
  it.each([
    [
      "a forged signature",
      () => request([{ id: "evt-1" }], { secret: "wrong" }),
      "test",
      401,
      "bad_signature",
    ],
    ["an unknown source", () => request([{ id: "evt-1" }]), "nope", 404, "unknown_source"],
  ])("refuses %s and records nothing", async (_name, req, source, status, code) => {
    const inbox = make();
    const response = await inbox.handle(req(), { source });
    expect(response.status).toBe(status);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(code);
    expect((await inbox.inspect()).events).toEqual([]);
  });

  it("refuses a body over the limit", async () => {
    const inbox = make({ maxBodyBytes: 32 });
    const response = await inbox.handle(request([{ id: "evt-1", payload: { text: "x".repeat(64) } }]), {
      source: "test",
    });
    expect(response.status).toBe(413);
    expect((await inbox.inspect()).events).toEqual([]);
  });
});
