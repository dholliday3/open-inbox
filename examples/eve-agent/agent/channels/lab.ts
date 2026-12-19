import { defineChannel, GET } from "eve/channels";

// The destination: each send starts a new session, so a second batch only reaches
// the first session if open-inbox continues it by id.
export default defineChannel({
  routes: [
    GET("/eve/v1/lab/state", async (request) => {
      const { handle, sentToLab } = await import("../lib/inbox.ts");
      const routeKey = new URL(request.url).searchParams.get("routeKey") ?? "";
      if (!handle.inbox) return Response.json({ route: null, batches: [], events: [], sentToLab });
      const seen = await handle.inbox.inspect({ routeKey });
      return Response.json({
        route: seen.route,
        batches: seen.batches.map((b) => ({ id: b.id, status: b.status, sessionId: b.sessionId })),
        events: seen.events.map((e) => ({
          sourceEventId: e.sourceEventId,
          batchId: e.batchId,
          type: e.type,
          status: e.status,
          trust: e.trust,
          duplicates: e.duplicates,
        })),
        sentToLab,
      });
    }),
  ],
  async receive({ message, target, ...send }, { from }) {
    const { topic } = target as { topic: string };
    return await from(`lab:${topic}:${send.idempotencyKey ?? crypto.randomUUID()}`).send(message, send);
  },
});
