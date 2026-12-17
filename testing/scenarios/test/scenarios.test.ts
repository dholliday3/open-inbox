import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadScenarios, parseScenario, runScenario, type Scenario } from "../src/index.js";

const scenarios = loadScenarios(fileURLToPath(new URL("../scenarios", import.meta.url)));
const byId = (id: string): Scenario => {
  const found = scenarios.find((s) => s.id === id);
  if (!found) throw new Error(`no scenario ${id}`);
  return structuredClone(found);
};

describe("scenario library", () => {
  it.each(scenarios.map((s) => [s.id, s] as const))("%s", async (_id, scenario) => {
    const { failures } = await runScenario(scenario);
    expect(failures).toEqual([]);
  });
});

describe("runner", () => {
  it("fails a scenario whose delivery expectation isn't met, naming the expectation and the events", async () => {
    const broken = byId("linear-burst-one-batch");
    broken.expect.deliveries = [
      { route: "linear:issue:ENG-1", events: ["u1", "u2"] },
      { route: "linear:issue:ENG-2", events: ["o1"] },
    ];
    const { failures } = await runScenario(broken);
    expect(failures).toContain(
      "deliveries[0]: expected linear:issue:ENG-1 to get [u1, u2] 1 time(s), got 0. Turns on that route: [u1, u2, u3]",
    );
    expect(failures).toContain("unexpected delivery: linear:issue:ENG-1 got [u1, u2, u3]");
  });

  it("fails on a ledger, refusal or outbox expectation, naming the event", async () => {
    const ledger = byId("linear-duplicate-once");
    ledger.expect.ledger = { c1: { duplicates: 1 } };
    expect((await runScenario(ledger)).failures).toEqual([
      "ledger.c1.duplicates: expected 1, got 2 (event c1)",
    ]);

    const refusal = byId("refuse-stale");
    refusal.expect.refused = { l: "bad_signature", r: "stale_timestamp" };
    expect((await runScenario(refusal)).failures).toEqual([
      "refused.l: expected bad_signature, got stale_timestamp (event l)",
    ]);

    const outbox = byId("outbox-approval");
    outbox.expect.outbox = { reply: { status: "sent" }, oops: { status: "sent" } };
    expect((await runScenario(outbox)).failures).toEqual([
      "outbox.oops.status: expected sent, got declined (message oops)",
    ]);
  });

  it("refuses a malformed scenario instead of passing it by doing nothing", () => {
    expect(() => parseScenario("id: x\nsources: [linear]\ntimeline: []\nexpect: { deliveries: [] }")).toThrow(
      "needs a timeline",
    );
    expect(() =>
      parseScenario(
        "id: x\nsources: [linear]\ntimeline: [{ at: soon, crash: drain }]\nexpect: { deliveries: [] }",
      ),
    ).toThrow('"soon" isn\'t a duration');
    const hook = "{ webhook: { source: linear, fixture: issue-created, id: c1 } }";
    expect(() =>
      parseScenario(`id: x\nsources: [linear]\ntimeline: [${hook}]\nexpect: { deliverys: [] }`),
    ).toThrow('expect: unknown key "deliverys"');
    expect(() =>
      parseScenario(
        "id: x\nsources: [linear]\ntimeline: [{ webhook: { source: linear, fixture: issue-created, id: c1, forged: true } }]\nexpect: { deliveries: [] }",
      ),
    ).toThrow('webhook: unknown key "forged"');
    expect(() =>
      parseScenario(
        `id: x\nsources: [linear]\ntimeline: [{ at: 1h, crash: drain }, { at: 0s, crash: drain }]\nexpect: { deliveries: [] }`,
      ),
    ).toThrow("earlier than the step before it");
  });
});
