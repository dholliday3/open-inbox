# open-inbox

An always-on inbox and outbox for AI agents, as a library on Postgres. Events from any source (webhooks, email, product events) are:
- verified, recorded once, and filtered;
- routed to the right conversation and batched;
- handed to your agent runtime.

What the agent sends is paced, held for quiet hours, digested, or approved by a person first.

It follows Anthropic's [Building always-on agents](https://claude.com/resources/articles/building-always-on-agents) and plugs into eve first. It doesn't rebuild what the runtime already does: durable runs, sessions, timers and human-in-the-loop stay with the runtime.

**Status:** planning. Nothing is built yet.

- [docs/design.md](docs/design.md): what it is, how it works, and why.
- [PLAN.md](PLAN.md): the public API, and milestones M0–M9, each with how it's proven.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): exactly-once tests, scenarios, load tests and the triage eval.
- [docs/context.md](docs/context.md): facts about eve, Dwight, the sources and DBOS, and the decisions behind the design.
- [AGENTS.md](AGENTS.md): guiding principles and rules for anyone, person or agent, working on it.

## The idea in one example

```ts
import { openInbox } from "open-inbox";
import { postgres } from "open-inbox/pg";
import { linear, resendInbound, posthog } from "open-inbox/sources";
import { eveRuntime } from "open-inbox/eve";

const eve = eveRuntime({ destination: () => ({ channel: slack, target: { channelId: INBOX_CHANNEL } }) });

export const inbox = openInbox({
  storage: postgres(pool),
  sources: [linear({ secret }), resendInbound({ secret, apiKey }), posthog({ secret })],
  rules: [{ name: "urgent-bugs", match: { type: "linear.issue.created", "payload.priority": 1 }, then: "deliver" }],
  defaultAction: "keep",                       // quiet by default
  runtime: eve,
  production: true,
});

// agent/channels/inbox.ts     → export default eve.channel(inbox);
// agent/schedules/sweep.ts    → export default eve.sweep(inbox, { outbox });
```

## Where it fits

| Project | Answers |
|---|---|
| [open-connect](https://github.com/dholliday3/open-connect) | How does the agent reach a tool, with which credential? |
| [open-memory](https://github.com/dholliday3/open-memory) | What has the agent learned, and who may it recall it for? |
| open-inbox | What happened that the agent should act on, and how does it answer? |
