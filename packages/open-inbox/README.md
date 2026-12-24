# @dholliday3/open-inbox

An always-on inbox and outbox for AI agents, as a TypeScript library on Postgres. Webhooks and email are verified, recorded once, filtered by rules, routed to the right conversation, batched, and handed to your agent. What the agent sends is paced, held for quiet hours, digested, or approved by a person first.

Using [eve](https://www.npmjs.com/package/eve)? Install [@dholliday3/open-inbox-eve](https://www.npmjs.com/package/@dholliday3/open-inbox-eve) instead: one mount file sets all of this up.

```sh
pnpm add @dholliday3/open-inbox pg
DATABASE_URL=postgres://… npx open-inbox migrate
```

```ts
import { callbackRuntime, openInbox } from "@dholliday3/open-inbox";
import { postgres } from "@dholliday3/open-inbox/pg";
import { github, linear } from "@dholliday3/open-inbox/sources";
import pg from "pg";

const inbox = openInbox({
  storage: postgres(new pg.Pool({ connectionString: process.env.DATABASE_URL })),
  sources: [
    linear({ secret: process.env.LINEAR_WEBHOOK_SECRET! }),
    github({ secret: process.env.GITHUB_WEBHOOK_SECRET! }),
  ],
  rules: [{ name: "new-tickets", match: { type: "linear.issue.created" }, then: "deliver" }],
  defaultAction: "keep", // everything else is recorded without a turn
  runtime: callbackRuntime(async ({ events, route }) => {
    await yourAgent.send(route.routeKey, events);
  }),
  production: true,
});

// POST /webhooks/:source  →  inbox.handle(request, { source })
// every minute            →  inbox.sweep()
```

| Import | What it has |
|---|---|
| `@dholliday3/open-inbox` | `openInbox`, rules, `callbackRuntime`, in-memory storage |
| `/sources` | Linear, GitHub, Resend inbound email, PostHog, Standard Webhooks, timers |
| `/outbox` | `openOutbox`, and senders for Slack, Resend and webhooks. Your own `{ kind, send }` works too |
| `/pg` | Postgres storage and `migrate` |

It needs Node 24 or later. Its tests use fake providers that sign like the real ones; it hasn't yet run against real webhooks in production.

[Docs, every option and examples](https://github.com/dholliday3/open-inbox#readme). MIT.
