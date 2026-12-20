import inbox from "@dholliday3/open-inbox-eve";
import log from "../channels/inbox-log.ts";

// All an agent writes. `eve build` runs with none of these set; the inbox is built on the first request.
export default inbox({
  databaseUrl: process.env.DATABASE_URL,
  schema: process.env.INBOX_SCHEMA,
  sources: { linear: { secret: process.env.LINEAR_WEBHOOK_SECRET } },
  destination: (route) => ({ channel: log, target: { topic: route.routeKey } }),
  defaultAction: "deliver",
});
