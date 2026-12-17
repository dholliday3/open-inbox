import { describe, expect, it } from "vitest";
import { incoming, ManualClock, testPack } from "../../../testing/conformance/src/helpers.js";
import { callbackRuntime, memoryStorage, OpenInboxError, openInbox, Refusal } from "../src/index.js";

describe("options", () => {
  it("gives one error naming every bad field", () => {
    let error: unknown;
    try {
      openInbox({
        storage: {} as never,
        sources: [],
        runtime: callbackRuntime(async () => {}),
        production: "yes" as never,
        rules: [{ name: "", match: { colour: "red" }, then: "explode" as never }],
        batch: { settleMs: -1, maxEvents: 0 },
        spend: { turnsPerHour: 3 } as never,
      });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(OpenInboxError);
    expect((error as OpenInboxError).fields).toEqual([
      "storage",
      "production",
      "sources",
      "rules[0].name",
      "rules[0].then",
      "rules[0].match.colour",
      "batch.settleMs",
      "batch.maxEvents",
      "spend.turnsPerHour",
    ]);
  });

  it("refuses an unsigned source in production", () => {
    const unsigned = { ...testPack(), signed: false };
    expect(() =>
      openInbox({
        storage: memoryStorage(),
        sources: [unsigned],
        runtime: callbackRuntime(async () => {}),
        production: true,
      }),
    ).toThrow(Refusal);
  });

  it("keeps two instances apart", async () => {
    const make = () =>
      openInbox({
        storage: memoryStorage(),
        sources: [testPack()],
        runtime: callbackRuntime(async () => {}),
        production: true,
        clock: new ManualClock(),
        autoDrain: false,
      });
    const a = make();
    const b = make();
    await a.ingest(incoming("evt-1"), { source: "test" });
    expect((await a.inspect()).events).toHaveLength(1);
    expect((await b.inspect()).events).toHaveLength(0);
    const second = await b.ingest(incoming("evt-1"), { source: "test" });
    expect(second.accepted).toHaveLength(1);
  });
});
