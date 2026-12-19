import { describe, expect, it } from "vitest";
import { incoming, testPack } from "../../../testing/conformance/src/helpers.js";
import {
  applyRules,
  callbackRuntime,
  type InboxEvent,
  memoryStorage,
  openInbox,
  type Rule,
} from "../src/index.js";

function make(rules: Rule[] = [], storage = memoryStorage()) {
  const inbox = openInbox({
    storage,
    sources: [testPack()],
    runtime: callbackRuntime(async () => ({})),
    production: true,
    autoDrain: false,
    rules,
    defaultAction: "keep",
  });
  return { inbox, storage };
}

async function statusOf(inbox: ReturnType<typeof make>["inbox"], id: string) {
  await inbox.process();
  const { events } = await inbox.inspect({ limit: 100 });
  const event = events.find((e) => e.sourceEventId === id);
  return [event?.status, event?.rule];
}

const comment = (id: string, body: string, labels: string[] = []) =>
  incoming(id, {
    type: "linear.comment.created",
    subject: "LIN-1",
    payload: { data: { body, issue: { labels: labels.map((name) => ({ id: name, name })) } } },
  });

describe("stored rules", () => {
  it("applies a rule saved at runtime to the next events, with no restart", async () => {
    const { inbox } = make();
    await inbox.ingest(comment("a", "hi @dwight"), { source: "test" });
    expect(await statusOf(inbox, "a")).toEqual(["kept", null]);

    await inbox.rules.put({
      name: "mentions",
      position: 0,
      match: { "payload.data.body": "*@dwight*" },
      then: "deliver",
    });
    await inbox.ingest(comment("b", "hi @dwight"), { source: "test" });
    expect(await statusOf(inbox, "b")).toEqual(["pending", "mentions"]);

    expect(await inbox.rules.remove("mentions")).toBe(true);
    await inbox.ingest(comment("c", "hi @dwight"), { source: "test" });
    expect(await statusOf(inbox, "c")).toEqual(["kept", null]);
  });

  it("reaches another instance on the same storage", async () => {
    const storage = memoryStorage();
    const one = make([], storage).inbox;
    const two = make([], storage).inbox;
    await one.rules.put({ name: "all", position: 0, match: { source: "test" }, then: "drop" });
    await two.ingest(comment("a", "x"), { source: "test" });
    expect(await statusOf(two, "a")).toEqual(["dropped", "all"]);
  });

  it("runs after the rules in code, so a code guard can't be got past", async () => {
    const { inbox } = make([
      { name: "ignore-self", match: { "payload.data.body": "from the agent*" }, then: "drop" },
    ]);
    await inbox.rules.put({ name: "everything", position: 0, match: { source: "test" }, then: "deliver" });
    await inbox.ingest([comment("a", "from the agent: done"), comment("b", "from a person")], {
      source: "test",
    });
    expect(await statusOf(inbox, "a")).toEqual(["dropped", "ignore-self"]);
    expect(await statusOf(inbox, "b")).toEqual(["pending", "everything"]);
  });

  it("keeps rules per tenant", async () => {
    const storage = memoryStorage();
    const inbox = openInbox({
      storage,
      sources: [testPack()],
      runtime: callbackRuntime(async () => ({})),
      production: true,
      autoDrain: false,
      tenancy: { from: () => "acme" },
    });
    await inbox.rules.put(
      { name: "drop", position: 0, match: { source: "test" }, then: "drop" },
      { tenant: "acme" },
    );
    expect(await inbox.rules.list({ tenant: "other" })).toEqual([]);
    expect((await inbox.rules.list({ tenant: "acme" })).map((r) => r.name)).toEqual(["drop"]);
  });

  it("refuses a rule that isn't plain data", async () => {
    const { inbox } = make();
    await expect(
      inbox.rules.put({ name: "fn", position: 0, match: (() => true) as never, then: "deliver" }),
    ).rejects.toThrow(/rule\.match/);
    await expect(
      inbox.rules.put({ name: "bad", position: 1.5, match: { nope: 1 }, then: "wake" as never }),
    ).rejects.toThrow(/rule\.then.*rule\.match\.nope.*rule\.position|rule\.then/);
    await expect(
      inbox.rules.put({ name: "x", position: 0, match: { source: "test" }, then: "drop", extra: 1 } as never),
    ).rejects.toThrow(/rule\.extra/);
    expect(await inbox.rules.list()).toEqual([]);
  });
});

describe("matching", () => {
  const event = (payload: InboxEvent["payload"]) => ({ ...incoming("a"), payload }) as unknown as InboxEvent;
  const rule = (match: Rule["match"]): Rule[] => [{ name: "r", match, then: "deliver" }];

  it("matches text that contains a value with *value*", () => {
    expect(
      applyRules(rule({ "payload.body": "*@dwight*" }), event({ body: "hey @dwight look" }), "keep").action,
    ).toBe("deliver");
    expect(
      applyRules(rule({ "payload.body": "*@dwight*" }), event({ body: "hey dwight" }), "keep").action,
    ).toBe("keep");
  });

  it("matches a field of any item in a list", () => {
    const e = event({ labels: [{ name: "bug" }, { name: "dwight" }] });
    expect(applyRules(rule({ "payload.labels.name": "dwight" }), e, "keep").action).toBe("deliver");
    expect(applyRules(rule({ "payload.labels.name": "urgent" }), e, "keep").action).toBe("keep");
  });

  it("keeps a lone * meaning any text, as before", () => {
    expect(applyRules(rule({ "payload.body": "*" }), event({ body: "anything" }), "keep").action).toBe(
      "deliver",
    );
    expect(applyRules(rule({ "payload.body": "*" }), event({ body: 3 }), "keep").action).toBe("keep");
  });
});
