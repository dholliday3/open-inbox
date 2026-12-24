import inbox from "@dholliday3/open-inbox-eve";
import { type Dispatcher, PermanentDispatchError } from "@dholliday3/open-inbox-eve/outbox";
import tickets from "../channels/tickets.ts";
import { postToSlack } from "../lib/outbound.ts";

// The outbox decides whether and when; the app's own code does the posting.
const slack: Dispatcher = {
  kind: "slack",
  async send({ message, signal }) {
    const result = await postToSlack({ channel: message.recipient, text: message.body, signal });
    if (result.error === "channel_not_found") throw new PermanentDispatchError(result.error);
    if (!result.ok) throw new Error(result.error ?? "Slack refused the message"); // tried again later
    return { providerMessageId: result.ts };
  },
};

export default inbox({
  databaseUrl: process.env.DATABASE_URL,
  schema: process.env.INBOX_SCHEMA,
  // Linear's last retry comes about 7 hours after the first try. A resend is still delivered once.
  sources: { linear: { secret: process.env.LINEAR_WEBHOOK_SECRET, maxSkewMs: 8 * 3_600_000 } },
  destination: (route) => ({ channel: tickets, target: { topic: route.routeKey } }),
  rules: [
    { name: "ignore-self", match: { source: "linear", "actor.id": "agent-linear-user-id" }, then: "drop" },
    {
      name: "new-tickets",
      match: { type: "linear.issue.created", "payload.data.team.key": "ENG" },
      then: "deliver",
    },
    {
      name: "mentions",
      match: { type: "linear.comment.created", "payload.data.body": "*@agent*" },
      then: "deliver",
    },
  ],
  defaultAction: "keep",
  spend: { turnsPerRoutePerHour: 6, turnsPerSourcePerHour: 20 },
  outbox: { destinations: { slack } },
});
