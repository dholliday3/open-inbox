import inbox from "@dholliday3/open-inbox-eve";
import log from "../channels/inbox-log.ts";

export default inbox({
  databaseUrl: process.env.DATABASE_URL,
  sources: { linear: { secret: process.env.LINEAR_WEBHOOK_SECRET } },
  destination: (route) => ({ channel: log, target: { topic: route.routeKey } }),
  defaultAction: "deliver",
});
