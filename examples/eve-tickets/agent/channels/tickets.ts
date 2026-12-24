import { defineChannel, GET } from "eve/channels";

// Stands in for your Slack channel: each ticket gets a conversation of its own.
export default defineChannel({
  routes: [GET("/eve/v1/tickets/health", async () => new Response("ok"))],
  async receive({ message, target, ...send }, { from }) {
    const { topic } = target as { topic: string };
    return await from(`tickets:${topic}`).send(message, send);
  },
});
