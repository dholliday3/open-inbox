import { callbackRuntime, type DeliveryInput, memoryStorage, openInbox } from "@dholliday3/open-inbox-core";
import { timer } from "@dholliday3/open-inbox-sources/timer";
import { describe, expect, it } from "vitest";
import { fixedClock, NOW, refusal } from "./helpers.js";

describe("timer", () => {
  it("refuses every HTTP request", async () => {
    const request = new Request("https://agent.test/eve/v1/inbox/timer", { method: "POST", body: "[]" });
    expect(await refusal(timer(), request)).toBe("bad_signature");
  });

  it("ingests one event per schedule occurrence, deduped on the occurrence", async () => {
    const pack = timer();
    const deliveries: DeliveryInput[] = [];
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [pack],
      runtime: callbackRuntime(async (input) => void deliveries.push(input)),
      production: true,
      clock: fixedClock(),
      defaultAction: "deliver",
      autoDrain: false,
    });
    const first = await inbox.ingest(pack.occurrence("weekly-report", NOW), { source: "timer" });
    const again = await inbox.ingest(pack.occurrence("weekly-report", NOW), { source: "timer" });
    expect([first.accepted.length, again.duplicates.length]).toEqual([1, 1]);
    expect(first.accepted[0]).toMatchObject({ type: "timer.weekly-report", subject: "timer:weekly-report" });
  });
});
