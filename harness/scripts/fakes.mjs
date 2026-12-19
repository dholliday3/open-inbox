// The outside world the harness agent talks to. Nothing here calls a real provider.
// - Slack and Quarry, recording every call (as open-memory's eve-minimal check does).
// - The tracker: open-connect's fake OAuth provider (testing/fake-provider), whose /api/me answers a
//   bearer token it issued, and an OpenAPI spec for that one operation.
import { createServer } from "node:http";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export async function startFakes({ openConnectDir }) {
  const { startFakeProvider, CLIENT_ID, CLIENT_SECRET } = await import(
    pathToFileURL(join(openConnectDir, "testing/fake-provider/src/index.ts")).href
  );
  const provider = await startFakeProvider();
  const calls = [];
  const pushed = new Map();
  const slack = { down: false };
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const path = new URL(req.url, "http://x").pathname;
    const json = (value) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(value));
    };
    if (path === "/tracker/openapi.json") {
      calls.push({ service: "tracker", method: "GET spec" });
      return json({
        openapi: "3.0.3",
        info: { title: "Tracker", version: "1" },
        servers: [{ url: provider.url }],
        paths: {
          "/api/me": {
            get: {
              operationId: "getMe",
              summary: "Who the connected account is.",
              responses: { 200: { description: "The account." } },
            },
          },
        },
      });
    }
    if (path.startsWith("/slack/")) {
      const method = path.slice(7);
      const params = Object.fromEntries(new URLSearchParams(body));
      calls.push({ service: "slack", method, params, failed: slack.down });
      if (slack.down) return json({ ok: false, error: "service_unavailable" });
      if (method === "chat.postMessage") return json({ ok: true, channel: params.channel, ts: "1.0001" });
      if (method === "auth.test") return json({ ok: true, user_id: "U0BOT" });
      return json({ ok: true });
    }
    calls.push({ service: "quarry", method: `${req.method} ${path}` });
    const input = body ? JSON.parse(body) : {};
    if (path === "/v1/lookup")
      return json({
        documents: input.uris.map((uri) =>
          uri.startsWith("https://docs.acme.example/")
            ? { uri, found: true, acl: ["domain:acme.example"], version: "1" }
            : { uri, found: false },
        ),
      });
    if (path === "/v1/me/acl") return json({ tokens: ["domain:acme.example"] });
    if (path === "/v1/changes") return json({ changes: [], cursor: "c1", more: false });
    if (path === "/v1/search")
      return json({
        results: [...pushed.values()].map((d) => ({
          id: d.external_id,
          title: d.title,
          url: d.url,
          source_id: "memory",
          score: 1,
        })),
      });
    if (path.endsWith("/documents")) {
      for (const e of input.events) if (e.type === "upsert") pushed.set(e.document.external_id, e.document);
      return json({ ok: true });
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    provider,
    clientId: CLIENT_ID,
    clientSecret: CLIENT_SECRET,
    calls,
    pushed,
    slack,
    close: async () => {
      server.closeAllConnections();
      server.close();
      await provider.close();
    },
  };
}
