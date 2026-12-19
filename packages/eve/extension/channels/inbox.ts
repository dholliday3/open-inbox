import { defineChannel, POST } from "eve/channels";
import { ready } from "../lib/inbox.js";

const SOURCE = /^[a-z0-9][a-z0-9-]*$/;

// The path is fixed: eve reads routes when it builds, before the mount's config exists.
export default defineChannel({
  routes: [
    POST("/eve/v1/inbox/:source", async (request, ctx) => {
      const source = ctx.params.source ?? "";
      if (!SOURCE.test(source)) return new Response("not found", { status: 404 });
      const { inbox, runtime } = await ready();
      if (!inbox) return new Response("not found", { status: 404 });
      runtime.bind({ to: ctx.to, attachSession: ctx.attachSession });
      return inbox.handle(request, { source, waitUntil: ctx.waitUntil });
    }),
  ],
});
