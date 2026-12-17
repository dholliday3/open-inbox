import { callbackRuntime, type DeliveryInput, memoryStorage, openInbox } from "@open-inbox/core";
import { fakeLinear, LINEAR_COMMENT_SAMPLE } from "@open-inbox/fakes";
import { linear } from "@open-inbox/sources/linear";
import { describe, expect, it } from "vitest";
import { accept, fixedClock, NOW, refusal } from "./helpers.js";

const SECRET = "lin_wh_test_secret";
const pack = linear({ secret: SECRET });
const fake = fakeLinear(SECRET);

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
      sourceEventId: "d-1",
      type: "linear.issue.created",
      subject: "linear:issue:LIN-1778",
      routeKey: "linear:issue:LIN-1778",
      subjectVersion: "2026-12-17T08:59:00.000Z",
      trust: "internal",
      actor: { name: "Ada Lovelace", isBot: false },
    });
  });

  it("parses Linear's documented comment sample onto its issue's route, without a version", async () => {
    const sample = fake.request(LINEAR_COMMENT_SAMPLE, { delivery: "d-2" });
    const [event] = await accept(pack, sample, new Date(LINEAR_COMMENT_SAMPLE.webhookTimestamp as number));
    expect(event).toMatchObject({
      sourceEventId: "d-2",
      type: "linear.comment.created",
      subject: "linear:issue:LIN-1778",
      routeKey: "linear:issue:LIN-1778",
    });
    expect(event?.subjectVersion).toBeUndefined();
  });

  it("marks an app or integration actor as a bot", async () => {
    const request = fake.request(
      { ...LINEAR_COMMENT_SAMPLE, actor: { id: "app-1", type: "OauthClient", name: "Sync bot" } },
      { delivery: "d-3" },
    );
    const [event] = await accept(pack, request, new Date(LINEAR_COMMENT_SAMPLE.webhookTimestamp as number));
    expect(event?.actor).toEqual({ id: "app-1", name: "Sync bot", isBot: true });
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
    await inbox.drain({ routeKey: "linear:issue:LIN-1778" });
    const late = await inbox.handle(
      fake.issueUpdated({ updatedAt: "2026-12-17T08:59:10.000Z" }, { at: NOW, delivery: "old" }),
      { source: "linear" },
    );
    expect([newer.status, late.status]).toEqual([200, 200]);
    await inbox.process();
    await inbox.drain({ routeKey: "linear:issue:LIN-1778" });

    const { events } = await inbox.inspect({ routeKey: "linear:issue:LIN-1778" });
    const status = Object.fromEntries(events.map((e) => [e.sourceEventId, [e.status, e.reason]]));
    expect(status).toEqual({ new: ["delivered", null], old: ["stale", "older_version"] });
    expect(deliveries.flatMap((d) => d.events.map((e) => e.sourceEventId))).toEqual(["new"]);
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
