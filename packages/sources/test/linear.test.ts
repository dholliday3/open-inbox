import { callbackRuntime, type DeliveryInput, memoryStorage, openInbox } from "@dholliday3/open-inbox-core";
import { fakeLinear, LINEAR_COMMENT_SAMPLE } from "@dholliday3/open-inbox-fakes";
import { linear } from "@dholliday3/open-inbox-sources/linear";
import { describe, expect, it } from "vitest";
import { accept, fixedClock, NOW, refusal } from "./helpers.js";

const SECRET = "lin_wh_test_secret";
const pack = linear({ secret: SECRET });
const fake = fakeLinear(SECRET);
const ISSUE = "linear:issue:9e4a3b2c-1d0e-4f5a-8b7c-6d5e4f3a2b1c";

describe("linear", () => {
  it("refuses a request signed with another secret", async () => {
    expect(await refusal(pack, fake.issueCreated({}, { at: NOW, signWith: "other" }))).toBe("bad_signature");
  });

  it("refuses a body changed after signing", async () => {
    const signed = fake.issueCreated({}, { at: NOW });
    const body = (await signed.text()).replace("Checkout fails", "Checkout works");
    const forged = new Request(signed.url, { method: "POST", body, headers: signed.headers });
    expect(await refusal(pack, forged)).toBe("bad_signature");
  });

  it("refuses a webhookTimestamp more than 60 s from now, in either direction", async () => {
    expect(await refusal(pack, fake.issueCreated({}, { at: new Date(NOW.getTime() - 60_001) }))).toBe(
      "stale_timestamp",
    );
    expect(await refusal(pack, fake.issueCreated({}, { at: new Date(NOW.getTime() + 60_001) }))).toBe(
      "stale_timestamp",
    );
    expect(await refusal(pack, fake.issueCreated({}, { at: new Date(NOW.getTime() - 60_000) }))).toBe(
      "accepted",
    );
  });

  it("accepts a signed issue and normalises it", async () => {
    const [event] = await accept(pack, fake.issueCreated({}, { at: NOW, delivery: "d-1" }));
    expect(event).toMatchObject({
      sourceEventId: expect.stringContaining(":Issue:create:"),
      type: "linear.issue.created",
      subject: ISSUE,
      routeKey: ISSUE,
      trust: "internal",
      actor: { name: "Ada Lovelace", isBot: false },
    });
  });

  it("parses Linear's documented comment sample onto its issue's route, without a version", async () => {
    const sample = fake.request(LINEAR_COMMENT_SAMPLE, { delivery: "d-2" });
    const [event] = await accept(pack, sample, new Date(LINEAR_COMMENT_SAMPLE.webhookTimestamp as number));
    expect(event).toMatchObject({
      type: "linear.comment.created",
      subject: ISSUE,
      routeKey: ISSUE,
      payload: expect.objectContaining({ identifier: "LIN-1778" }),
    });
    expect(event?.subjectVersion).toBeUndefined();
  });

  it("marks an app, integration or missing actor as a bot and the event untrusted", async () => {
    const request = fake.request(
      { ...LINEAR_COMMENT_SAMPLE, actor: { id: "app-1", type: "OauthClient", name: "Sync bot" } },
      { delivery: "d-3" },
    );
    const [event] = await accept(pack, request, new Date(LINEAR_COMMENT_SAMPLE.webhookTimestamp as number));
    expect(event?.actor).toEqual({ id: "app-1", name: "Sync bot", isBot: true });
    expect(event?.trust).toBe("untrusted");
    const { actor: _, ...noActor } = LINEAR_COMMENT_SAMPLE;
    const [anonymous] = await accept(
      pack,
      fake.request(noActor, { delivery: "d-4" }),
      new Date(LINEAR_COMMENT_SAMPLE.webhookTimestamp as number),
    );
    expect(anonymous?.trust).toBe("untrusted");
  });

  it("keeps one event when Linear resends a new issue under a new delivery id, even with a newer updatedAt", async () => {
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [pack],
      runtime: callbackRuntime(async () => {}),
      production: true,
      clock: fixedClock(),
      autoDrain: false,
    });
    const updatedAt = { first: "2026-12-17T08:59:00.000Z", retry: "2026-12-17T08:59:40.000Z" };
    for (const delivery of ["first", "retry"] as const) {
      const request = fake.issueCreated({ updatedAt: updatedAt[delivery] }, { at: NOW, delivery });
      const response = await inbox.handle(request, { source: "linear" });
      expect(response.status).toBe(200);
    }
    expect((await inbox.inspect({ routeKey: ISSUE })).events).toHaveLength(1);
  });

  it("keeps two different updates that share an updatedAt, and still drops a resend of either", async () => {
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [pack],
      runtime: callbackRuntime(async () => {}),
      production: true,
      clock: fixedClock(),
      autoDrain: false,
    });
    const labelled = { updatedFrom: { labelIds: [] } };
    const assigned = { updatedFrom: { assigneeId: null } };
    for (const change of [labelled, assigned, labelled]) {
      await inbox.handle(fake.issueUpdated({}, { at: NOW, ...change }), { source: "linear" });
    }
    const { events } = await inbox.inspect({ routeKey: ISSUE });
    expect(events.map((e) => [e.payload.updatedFrom, e.duplicates])).toEqual([
      [labelled.updatedFrom, 1],
      [assigned.updatedFrom, 0],
    ]);
  });

  it("marks a late retry older than the issue's last updatedAt stale, and delivers only the newer", async () => {
    const deliveries: DeliveryInput[] = [];
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [pack],
      runtime: callbackRuntime(async (input) => void deliveries.push(input)),
      production: true,
      clock: fixedClock(),
      defaultAction: "deliver",
      batch: { settleMs: 0, maxWaitMs: 0 },
      autoDrain: false,
    });
    const newer = await inbox.handle(
      fake.issueUpdated({ updatedAt: "2026-12-17T08:59:30.000Z" }, { at: NOW, delivery: "new" }),
      { source: "linear" },
    );
    await inbox.process();
    await inbox.drain({ routeKey: ISSUE });
    const late = await inbox.handle(
      fake.issueUpdated({ updatedAt: "2026-12-17T08:59:10.000Z" }, { at: NOW, delivery: "old" }),
      { source: "linear" },
    );
    expect([newer.status, late.status]).toEqual([200, 200]);
    await inbox.process();
    await inbox.drain({ routeKey: ISSUE });

    const { events } = await inbox.inspect({ routeKey: ISSUE });
    const status = Object.fromEntries(events.map((e) => [e.subjectVersion, [e.status, e.reason]]));
    expect(status).toEqual({
      "2026-12-17T08:59:30.000Z": ["delivered", null],
      "2026-12-17T08:59:10.000Z": ["stale", "older_version"],
    });
    expect(deliveries.flatMap((d) => d.events.map((e) => e.subjectVersion))).toEqual([
      "2026-12-17T08:59:30.000Z",
    ]);
  });

  it("still delivers a new issue whose webhook arrives after its first update", async () => {
    const delivered: string[] = [];
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [pack],
      runtime: callbackRuntime(async ({ events }) => void delivered.push(...events.map((e) => e.type))),
      production: true,
      clock: fixedClock(),
      rules: [{ name: "new-issues", match: { type: "linear.issue.created" }, then: "deliver" }],
      batch: { settleMs: 0, maxWaitMs: 0 },
      autoDrain: false,
    });
    await inbox.handle(fake.issueUpdated({ updatedAt: "2026-12-17T08:59:30.000Z" }, { at: NOW }), {
      source: "linear",
    });
    await inbox.process();
    await inbox.handle(fake.issueCreated({}, { at: NOW }), { source: "linear" });
    await inbox.process();
    await inbox.drain({ routeKey: ISSUE });
    expect(delivered).toEqual(["linear.issue.created"]);
  });

  it("with a secret per tenant, refuses a tenant that has none, and an empty map at construction", async () => {
    const perTenant = linear({ secret: { acme: SECRET } });
    expect(await refusal(perTenant, fake.issueCreated({}, { at: NOW }))).toBe("tenant_mismatch");
    expect(() => linear({ secret: {} })).toThrow(/secret map must give each tenant/);
  });

  it("is refused in production when built unsigned", () => {
    expect(() =>
      openInbox({
        storage: memoryStorage(),
        sources: [linear({ allowUnsigned: true })],
        runtime: callbackRuntime(async () => {}),
        production: true,
      }),
    ).toThrow(expect.objectContaining({ code: "unsigned_in_production" }));
  });
});
