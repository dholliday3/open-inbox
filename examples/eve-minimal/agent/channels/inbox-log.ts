import { defineChannel, GET } from "eve/channels";

// Stands in for your Slack or email channel: each inbox route gets a session of its own. eve matches a
// channel passed from a mount file by its routes, so a destination channel needs at least one.
export default defineChannel({
  routes: [GET("/eve/v1/inbox-log/health", async () => new Response("ok"))],
  async receive({ message, target, ...send }, { from }) {
    const { topic } = target as { topic: string };
    return await from(`inbox:${topic}`).send(message, send);
  },
});
