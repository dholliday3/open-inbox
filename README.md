# open-inbox

A webhook inbox and a message outbox for AI agents, as a TypeScript library on Postgres. Use it when an agent should act on what happens in your tools, not only when someone writes to it.

**Inbox.** Events come in from webhooks, email and your product. open-inbox:
- verifies each one, records it once, and filters it by your rules;
- routes it to the right conversation, and batches events that belong together;
- hands them to your agent runtime.

**Outbox.** What the agent sends is paced, held for quiet hours, digested, or approved by a person first.

> **It hasn't run against real Linear, GitHub, Resend or PostHog webhooks yet, or with a real eve agent posting to Slack.** Every test runs against fake providers that sign like the real ones. [Status](#status) says what's built and what isn't.

It follows Anthropic's [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) and plugs into [eve](https://www.npmjs.com/package/eve) first. It doesn't rebuild what the runtime already does: durable runs, sessions, timers and human-in-the-loop stay with the runtime.

- [docs/design.md](docs/design.md): what it is, how it works, and why.
- [PLAN.md](PLAN.md): the public API, and milestones M0–M9, each with how it's proven.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): exactly-once tests, scenarios, load tests and the triage eval.
- [docs/defaults.md](docs/defaults.md): where each default comes from, and the load test results.
- [docs/eve.md](docs/eve.md): steps to wire it into an eve agent and check it.
- [docs/context.md](docs/context.md): facts about eve, the sources and DBOS, and the decisions behind the design.
- [AGENTS.md](AGENTS.md): guiding principles and rules for anyone, person or agent, working on it.

## Drop it into an eve agent

Install one package and mount it in one file. It works on self-hosted eve and on eve hosted on Vercel.

```sh
pnpm add @dholliday3/open-inbox-eve
```

```ts
// agent/extensions/inbox.ts
import inbox from "@dholliday3/open-inbox-eve";
import { slackDispatcher } from "@dholliday3/open-inbox-eve/outbox";
import slack from "../channels/slack";

export default inbox({
  databaseUrl: process.env.DATABASE_URL,
  sources: {
    linear: { secret: process.env.LINEAR_WEBHOOK_SECRET },
    github: { secret: process.env.GITHUB_WEBHOOK_SECRET },
    resendInbound: { secret: process.env.RESEND_WEBHOOK_SECRET, apiKey: process.env.RESEND_API_KEY },
    posthog: { secret: process.env.POSTHOG_WEBHOOK_SECRET },
  },
  destination: () => ({ channel: slack, target: { channelId: "C0INBOX" } }),
  rules: [{ name: "urgent-bugs", match: { type: "linear.issue.created", "payload.data.priority": 1 }, then: "deliver" }],
  defaultAction: "keep", // quiet by default: unmatched events are kept, not delivered
  outbox: { destinations: { slack: slackDispatcher({ token: process.env.SLACK_BOT_TOKEN }) } },
});
```

That's the whole setup. The extension:

- serves `POST /eve/v1/inbox/<source>` and sweeps every minute;
- creates its tables in their own schema (`open_inbox`) on the first request;
- builds nothing until that request, so `eve build` runs with no secrets, a source whose secret isn't set is left out (its route answers 404), and an outbox destination without one refuses to send;
- waits out each batch's settle window inside the request's `waitUntil`, so on Vercel a batch is delivered before the function freezes;
- takes route locks as lease rows, so a pooled URL works, transaction-mode poolers included (Neon's `-pooler`, Supabase on 6543);
- runs inbox turns as their own principal, `open-inbox`: map it in your access code to only what those turns need;
- gives the agent an `inbox__send` tool when you configure an outbox.

Point each provider's webhook at `https://<your agent>/eve/v1/inbox/<source>` (`linear`, `github`, `resend-inbound`, `posthog`). [docs/eve.md](docs/eve.md) has every step and the checks. [examples/eve-minimal](examples/eve-minimal) is the smallest working agent; CI builds it with no secrets, then serves webhooks through PgBouncer. [examples/eve-tickets](examples/eve-tickets) starts an agent from new Linear tickets and posts to Slack through the app's own code. [examples/eve-agent](examples/eve-agent) runs eve evals.

Already have one place that sends your Slack messages? Give the outbox that instead of `slackDispatcher`: a destination is any `{ kind, send }`. See [your own sender](docs/eve.md#send-through-your-own-code).

Rules can also live in Postgres and change without a deploy: `npx open-inbox rules set '{"name":"mentions","position":0,"match":{"payload.data.body":"*@agent*"},"then":"deliver"}'`. They run after the rules in code.

Two packages: `@dholliday3/open-inbox-eve` for an eve agent, and `@dholliday3/open-inbox` (the engine, `/pg`, `/sources`, `/outbox` and the `open-inbox` command) for everything else; the eve package brings the other in.

To run a version that isn't on npm, pack it from this repo: `pnpm install`, then `node harness/pack.mjs --build --out <dir> .`, depend on both tarballs, and add a `pnpm.overrides` entry pointing `@dholliday3/open-inbox` at its tarball.

## Not on eve

`core` takes a Web `Request` and returns a `Response`, and delivers through any `RuntimeAdapter`. With `open-inbox`:

```ts
import { callbackRuntime, openInbox } from "@dholliday3/open-inbox";
import { postgres } from "@dholliday3/open-inbox/pg";

const inbox = openInbox({
  storage: postgres(pool),
  sources: [linear({ secret })],
  runtime: callbackRuntime(async ({ events, route, batch }) => ({ sessionId: await yourAgent.send(route, events) })),
  production: true,
  serverless: true, // on Vercel, Netlify or Lambda: pass the request's waitUntil to handle()
});
// POST /webhooks/:source → inbox.handle(request, { source, waitUntil })
// every minute → inbox.sweep()
```

Create the tables first: `DATABASE_URL=postgres://... npx open-inbox migrate`.

## The CLI

```sh
npx open-inbox migrate                                   # create or upgrade the tables
npx open-inbox inspect --route linear:issue:<issue UUID> # what arrived, what was decided and why, the batches
npx open-inbox inspect --status dead,failed --limit 20
npx open-inbox replay --event <id> --event <id>          # run rules and delivery again; the next sweep picks them up
npx open-inbox rules list                                # rules stored in Postgres; also rules set and rules remove
```

Each command takes `--schema` and connects with `DATABASE_URL` (or `--url`, which shows the password in `ps` and shell history). `inspect` and `replay` take `--tenant`, which defaults to `default`; with tenancy on, always pass it. The route key uses Linear's issue UUID, not the `ENG-12` identifier. `inspect` prints the newest 100 matching events (or `--limit`), oldest first, and leaves payloads out unless you pass `--payload`.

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

## Status

M0–M5, M7 and M8 are built: the ledger, rules, routing and batching, the Postgres engine, the sources (Linear, GitHub, Resend inbound, PostHog, Standard Webhooks, timers), triage, the outbox, the eve adapter, the CLI, and a load test. M6, wiring it into a real eve agent, isn't done, and the triage eval waits on it. Every test runs against fake providers that sign like the real ones. Nothing has run against real Linear, GitHub, Resend or PostHog webhooks, or a real eve agent posting to Slack, yet. The DBOS engine (M9) isn't built.

## License

MIT. See [LICENSE](LICENSE).
