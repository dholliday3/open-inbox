import { memoryStorage } from "@dholliday3/open-inbox";
import { memoryOutboxStorage } from "@dholliday3/open-inbox/outbox";
import inbox from "@dholliday3/open-inbox-eve";
import lab from "../channels/lab.ts";
import { handle, LINEAR_SECRET, SETTLE_MS, sentToLab } from "../lib/inbox.ts";

// The whole setup. With OPEN_INBOX_TEST_DATABASE_URL set (CI), it runs on Postgres and creates its tables on
// first use; without it, in memory.
const databaseUrl = process.env.OPEN_INBOX_TEST_DATABASE_URL;

export default inbox({
  ...(databaseUrl ? { databaseUrl, schema: `oi_example_${process.pid}` } : { storage: memoryStorage() }),
  sources: { linear: { secret: LINEAR_SECRET } },
  destination: (route) => ({ channel: lab, target: { room: "lab", topic: route.routeKey } }),
  defaultAction: "deliver",
  batch: { settleMs: SETTLE_MS, maxWaitMs: 5_000, maxEvents: 20 },
  outbox: {
    ...(databaseUrl ? {} : { storage: memoryOutboxStorage() }),
    destinations: {
      lab: {
        kind: "lab",
        async send({ message }) {
          sentToLab.push({ recipient: message.recipient, body: message.body });
          return { providerMessageId: `lab-${sentToLab.length}` };
        },
      },
    },
  },
  onReady: ({ inbox }) => {
    handle.inbox = inbox;
  },
});
