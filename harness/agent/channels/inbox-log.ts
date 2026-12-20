import { defineChannel, GET } from "eve/channels";

// The inbox's destination: each inbox route gets a session of its own. A destination channel needs a route.
export default defineChannel({
  routes: [GET("/eve/v1/inbox-log/health", async () => new Response("ok"))],
  async receive({ message, target, ...send }, { from }) {
    const { topic } = target as { topic: string };
    return await from(`inbox:${topic}`).send(message, send);
  },
});
