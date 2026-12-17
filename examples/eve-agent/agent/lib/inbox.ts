import { memoryStorage, openInbox } from "@open-inbox/core";
import { eveRuntime } from "@open-inbox/eve";
import { memoryOutboxStorage, openOutbox } from "@open-inbox/outbox";
import { linear } from "@open-inbox/sources";
import lab from "../channels/lab.ts";

/** Test-only secret; a real agent passes its secret from its config. */
export const LINEAR_SECRET = "lin_wh_example_secret";

export const sentToLab: Array<{ recipient: string; body: string }> = [];

export const runtime = eveRuntime({
  destination: (route) => ({ channel: lab, target: { room: "lab", topic: route.routeKey } }),
});

export const inbox = openInbox({
  storage: memoryStorage(),
  sources: [linear({ secret: LINEAR_SECRET })],
  runtime,
  production: true,
  defaultAction: "deliver",
  batch: { settleMs: 500, maxWaitMs: 5_000, maxEvents: 20 },
});

export const outbox = openOutbox({
  storage: memoryOutboxStorage(),
  destinations: {
    lab: {
      kind: "lab",
      async send({ message }) {
        sentToLab.push({ recipient: message.recipient, body: message.body });
        return { providerMessageId: `lab-${sentToLab.length}` };
      },
    },
  },
});
