import {
  callbackRuntime,
  type DeliveryInput,
  type InboxOptions,
  openInbox,
  type Storage,
} from "@dholliday3/open-inbox-core";
import { type ManualClock, testPack } from "../../../testing/conformance/src/index.js";

/** An inbox that records what it delivers, with batching set for the M2 tests. */
export function make(storage: Storage, clock: ManualClock, extra: Partial<InboxOptions> = {}) {
  const deliveries: DeliveryInput[] = [];
  const inbox = openInbox({
    storage,
    sources: [testPack()],
    production: true,
    clock,
    defaultAction: "deliver",
    batch: { settleMs: 2_000, maxWaitMs: 10_000, maxEvents: 10 },
    runtime: callbackRuntime(async (input) => {
      deliveries.push(input);
      return { sessionId: `session-${input.route.routeKey}` };
    }),
    ...extra,
  });
  return { inbox, deliveries };
}
