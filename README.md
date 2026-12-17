# open-inbox

An always-on inbox and outbox for AI agents, as a library on Postgres. Events from any source (webhooks, email, product events) are:
- verified, recorded once, and filtered;
- routed to the right conversation and batched;
- handed to your agent runtime.

What the agent sends is paced, held for quiet hours, digested, or approved by a person first.

It follows Anthropic's [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) and plugs into eve first. It doesn't rebuild what the runtime already does: durable runs, sessions, timers and human-in-the-loop stay with the runtime.

**Status:** M0–M5, M7 and M8 are built: the ledger, rules, routing and batching, the Postgres engine, the sources (Linear, Resend inbound, PostHog, Standard Webhooks, timers), triage, the outbox, the eve adapter, the CLI, and a load test. M6, wiring it into a real eve agent, isn't done, and the triage eval waits on it. Every test runs against fake providers that sign like the real ones. Nothing has run against real Linear, Resend or PostHog webhooks, or a real eve agent posting to Slack, yet. The DBOS engine (M9) isn't built.

- [docs/design.md](docs/design.md): what it is, how it works, and why.
- [PLAN.md](PLAN.md): the public API, and milestones M0–M9, each with how it's proven.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): exactly-once tests, scenarios, load tests and the triage eval.
- [docs/defaults.md](docs/defaults.md): where each default comes from, and the load test results.
- [docs/eve.md](docs/eve.md): steps to wire it into an eve agent and check it.
- [docs/context.md](docs/context.md): facts about eve, the sources and DBOS, and the decisions behind the design.
- [AGENTS.md](AGENTS.md): guiding principles and rules for anyone, person or agent, working on it.

## Install

open-inbox isn't on npm yet. Publishing it means publishing all seven packages (`open-inbox` and the six `@open-inbox/*` packages it re-exports). Until then, build it from this repo (Node 22.18 or later; 24 for eve) and add `packages/open-inbox` to your app as a local path dependency. Your app brings its own `pg`:

```sh
pnpm install && pnpm build             # in this repo
npm install /path/to/open-inbox/packages/open-inbox pg
```

Then create its tables in your Postgres. They go in their own schema, `open_inbox` by default:

```sh
DATABASE_URL=postgres://... npx open-inbox migrate
```

## Drop it into an eve agent

```ts
// agent/lib/inbox.ts
import pg from "pg";
import { openInbox } from "open-inbox";
import { postgres, postgresOutbox } from "open-inbox/pg";
import { linear, resendInbound, posthog } from "open-inbox/sources";
import { openOutbox, slackDispatcher } from "open-inbox/outbox";
import { eveRuntime } from "open-inbox/eve";
import slack from "../channels/slack.ts";

const pool = new pg.Pool({ connectionString: config.databaseUrl });

export const runtime = eveRuntime({
  destination: () => ({ channel: slack, target: { channelId: config.inboxChannelId } }),
});

export const inbox = openInbox({
  storage: postgres(pool),
  sources: [
    linear({ secret: config.linearWebhookSecret }),
    resendInbound({ secret: config.resendWebhookSecret, apiKey: config.resendApiKey }),
    posthog({ secret: config.posthogWebhookSecret }),
  ],
  rules: [{ name: "urgent-bugs", match: { type: "linear.issue.created", payload: { data: { priority: 1 } } }, then: "deliver" }],
  defaultAction: "keep", // quiet by default: unmatched events are kept, not delivered
  runtime,
  production: true,
});

export const outbox = openOutbox({
  storage: postgresOutbox(pool),
  destinations: { slack: slackDispatcher({ token: config.slackBotToken }) },
});
```

```ts
// agent/channels/inbox.ts: serves POST /eve/v1/inbox/<source>
import { inbox, runtime } from "../lib/inbox.ts";
export default runtime.channel(inbox);

// agent/schedules/inbox-sweep.ts: the safety net, every minute
import { inbox, outbox, runtime } from "../lib/inbox.ts";
export default runtime.sweep(inbox, { outbox });

// agent/tools/outbox__send.ts: one tool for everything the agent sends
import { outboxSendTool } from "open-inbox/eve";
import { outbox } from "../lib/inbox.ts";
export default outboxSendTool(outbox, { destinations: ["slack"] });
```

`config` stands for wherever your agent keeps its settings and secrets. Point each provider's webhook at `https://<your agent>/eve/v1/inbox/<source>` (`linear`, `resend-inbound`, `posthog`) with the same signing secret. [examples/eve-agent](examples/eve-agent) is a working agent built this way; CI runs its eve evals.

Not on eve? Use `callbackRuntime(async ({ events, route, batch }) => ...)` from `open-inbox`, mount `inbox.handle(request, { source })` on any `Request → Response` route, and call `inbox.sweep()` every minute.

## The CLI

```sh
npx open-inbox migrate                                   # create or upgrade the tables
npx open-inbox inspect --route linear:issue:<issue UUID> # what arrived, what was decided and why, the batches
npx open-inbox inspect --status dead,failed --limit 20
npx open-inbox replay --event <id> --event <id>          # run rules and delivery again; the next sweep picks them up
```

Each command takes `--schema` and connects with `DATABASE_URL` (or `--url`, which shows the password in `ps` and shell history). `inspect` and `replay` take `--tenant`, which defaults to `default`; with tenancy on, always pass it. The route key uses Linear's issue UUID, not the `ENG-12` identifier. `inspect` leaves payloads out unless you pass `--payload`.

## The idea in one picture

```
provider ──signed webhook──▶ verify ─▶ ledger (once per provider id) ─▶ rules / triage ─▶ route key ─▶ batch ─▶ eve session
                                                                                                                   │
            Slack, email, webhooks ◀── pace · quiet hours · digest · approval ◀── outbox ◀──── agent's send tool ◀─┘
```

## Where it fits

| Project | Answers |
|---|---|
| [open-connect](https://github.com/dholliday3/open-connect) | How does the agent reach a tool, with which credential? |
| [open-memory](https://github.com/dholliday3/open-memory) | What has the agent learned, and who may it recall it for? |
| open-inbox | What happened that the agent should act on, and how does it answer? |

## License

MIT. See [LICENSE](LICENSE).
