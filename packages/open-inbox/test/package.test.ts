import { fakeLinear } from "@open-inbox/fakes";
import { describe, expect, it } from "vitest";

describe("the open-inbox package", () => {
  it("serves the README's imports from one package, and they work together", async () => {
    const { openInbox, memoryStorage, callbackRuntime } = await import("open-inbox");
    const { postgres, migrate } = await import("open-inbox/pg");
    const { linear, resendInbound, posthog } = await import("open-inbox/sources");
    const { openOutbox, resendDispatcher } = await import("open-inbox/outbox");
    const { eveRuntime, outboxSendTool } = await import("open-inbox/eve");
    for (const fn of [
      postgres,
      migrate,
      resendInbound,
      posthog,
      openOutbox,
      resendDispatcher,
      eveRuntime,
      outboxSendTool,
    ]) {
      expect(fn).toBeTypeOf("function");
    }

    const delivered: string[] = [];
    const inbox = openInbox({
      storage: memoryStorage(),
      sources: [linear({ secret: "lin_wh_package" })],
      production: true,
      defaultAction: "deliver",
      batch: { settleMs: 1, maxWaitMs: 10 },
      runtime: callbackRuntime(async ({ events }) => {
        delivered.push(...events.map((e) => e.type));
      }),
    });
    const response = await inbox.handle(fakeLinear("lin_wh_package").issueCreated(), { source: "linear" });
    expect(response.status).toBe(200);
    await new Promise((r) => setTimeout(r, 50));
    await inbox.idle();
    await inbox.close();
    expect(delivered).toHaveLength(1);
  });
});
