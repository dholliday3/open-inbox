import { defineExtension } from "eve/extension";
import { configSchema } from "./lib/config.js";
import { remembering } from "./lib/mount.js";

/**
 * open-inbox as an eve extension. Mount it in `agent/extensions/inbox.ts`:
 *
 * ```ts
 * import inbox from "@dholliday3/open-inbox-eve";
 * import slack from "../channels/slack";
 *
 * export default inbox({
 *   databaseUrl: process.env.DATABASE_URL,
 *   sources: { linear: { secret: process.env.LINEAR_WEBHOOK_SECRET } },
 *   destination: () => ({ channel: slack, target: { channelId: "C0INBOX" } }),
 * });
 * ```
 *
 * It serves webhooks at `/eve/v1/inbox/<source>`, sweeps every minute, creates its tables on first use, and
 * builds nothing until the first request, so `eve build` needs no secrets.
 */
export default defineExtension({ config: remembering(configSchema) });
