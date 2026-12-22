import { defineChannel, POST } from "eve/channels";
import { ready } from "../lib/inbox.js";

// The path is fixed: eve reads routes when it builds, before the mount's config exists.
export default defineChannel({
  routes: [
    POST("/eve/v1/inbox/:source", async (request, ctx) => {
      const { inbox, runtime } = await ready();
      if (!inbox) return new Response("not found", { status: 404 });
      runtime.bind({ to: ctx.to, attachSession: ctx.attachSession });
      return inbox.handle(request, { source: ctx.params.source ?? "", waitUntil: ctx.waitUntil });
    }),
  ],
});
