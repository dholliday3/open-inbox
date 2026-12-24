# open-inbox in an eve agent

One package and one mount file give an eve agent an inbox for webhooks and an outbox. It works on self-hosted eve (a long-running Node process on Dokku, a VM or a container) and on eve hosted on Vercel. Every open-inbox test uses fake Linear, GitHub, Resend and PostHog webhooks that sign like the real ones, so expect the first real webhook of each kind to be the first real test of that source.

## 1. Install

```sh
pnpm add @dholliday3/open-inbox-eve
```

eve is a peer dependency, so the agent keeps one copy. Check with `pnpm why eve`: two copies split eve's channel and schedule registries.

It works with eve 1.0.0 and every later 1.x release. The package is built with eve 1.0.0, because eve refuses an extension built with a newer eve than the agent's, and CI runs everything on eve 1.0.0, 1.20.0 and the newest release.

It brings in `@dholliday3/open-inbox`, the one other package. To run a version that isn't on npm, pack both from this repo (`pnpm install`, then `node harness/pack.mjs --build --out <dir> .`), depend on `file:<dir>/dholliday3-open-inbox-eve-0.1.0.tgz`, and add a `pnpm.overrides` entry pointing `@dholliday3/open-inbox` at its tarball.

## 2. Mount it

```ts
// agent/extensions/inbox.ts
import inbox from "@dholliday3/open-inbox-eve";
import slack from "../channels/slack";

export default inbox({
  databaseUrl: process.env.DATABASE_URL,
  sources: {
    linear: { secret: process.env.LINEAR_WEBHOOK_SECRET },
    github: { secret: process.env.GITHUB_WEBHOOK_SECRET },
    resendInbound: { secret: process.env.RESEND_WEBHOOK_SECRET, apiKey: process.env.RESEND_API_KEY },
    posthog: { secret: process.env.POSTHOG_WEBHOOK_SECRET },
  },
  destination: () => ({ channel: slack, target: { channelId: "<inbox channel id>" } }),
  rules: [
    { name: "ignore-bots", match: { source: "linear", actor: { isBot: true } }, then: "drop" },
    { name: "ignore-self", match: { source: "linear", actor: { id: "<the agent's Linear user id>" } }, then: "drop" },
  ],
  defaultAction: "keep",
  spend: { turnsPerRoutePerHour: 6, turnsPerSourcePerHour: 20 },
});
```

What the mount does for you:

| | |
|---|---|
| Webhooks | `POST /eve/v1/inbox/<source>`: `linear`, `github`, `resend-inbound`, `posthog`, and the `name` of each `standardWebhooks` entry |
| Sweep | every minute, inbox and outbox |
| Tables | created or upgraded in schema `open_inbox` on the first request. Set `migrate: false` if a deploy step runs `npx open-inbox migrate` instead. The database role needs `CREATE` on the database only if the schema doesn't exist yet, and `CREATE` on the schema only when an upgrade adds to it |
| Build | nothing is built until the first request, so `eve build` needs no secrets. A source whose secret isn't set is left out, and its route answers 404. With no source set, every inbox route answers 404 and the sweep does nothing |
| Hosting | `serverless` is on: each request waits out its batch's settle window inside eve's `waitUntil`, so nothing depends on a timer outliving the response. This is what Vercel needs, and it's harmless on a long-running host |
| Postgres | route locks are lease rows, so a direct URL and a pooled one both work, transaction-mode poolers included. The pool it makes from `databaseUrl` has 3 connections (`poolMax`); pass `pool` to use yours |
| Turn identity | inbox turns run as their own principal, `open-inbox` (`INBOX_AUTH` from `@dholliday3/open-inbox-eve/runtime`) |
| Tool | `inbox__send`, when you configure an `outbox` (named after the mount file: `inbox.ts` gives `inbox__`) |

Every other option (`rules`, `defaultAction`, `triage`, `routeKey`, `batch`, `retry`, `spend`, `tenancy`, `redact`, `logger`, `format`, `turnPolicy`, `auth`) is the same as in [configuration.md](configuration.md).

**One mount per agent.** The webhook path is fixed, so a second mount's sources would never get theirs. For several inboxes in one agent, see [Wiring it by hand](#wiring-it-by-hand).

**The destination channel needs a route.** The mount file and the agent's `channels/` folder can be bundled apart, and eve then matches the channel you pass by its routes. Slack and the other built-in channels have them; a custom channel needs at least one.

## 3. Give inbox turns their own permissions

Map the `open-inbox` principal in your access code to a group with only what inbox turns need, such as replying in their thread. Map anything unmatched to no groups, so a mistake denies every tool rather than granting them.

**Don't work an inbox thread with admin tools.** A person's reply in one of these threads runs with that person's tools, and the thread's history includes the email or webhook that started it, so an instruction hidden in that email can reach a powerful turn.

## 4. Stop the agent waking itself

If the agent writes to Linear with a person's API key, its comments arrive as that person's comments and wake it again. Keep a code rule that drops events from the agent's own actor (the `ignore-self` rule above), and set `spend` caps. Code rules run before stored rules, so a runtime change can't remove that guard.

## 5. Change what wakes the agent without a deploy

Stored rules live in Postgres and run after the rules in code:

```sh
npx open-inbox rules set '{"name":"mentions","position":0,"match":{"source":"linear","payload.data.body":"*@agent*"},"then":"deliver"}'
npx open-inbox rules set '{"name":"labelled","position":1,"match":{"source":"linear","payload.data.labels.name":"agent"},"then":"deliver"}'
npx open-inbox rules list
npx open-inbox rules remove --name labelled
```

`"*text*"` matches text containing it, and a path through a list (`labels.name`) matches if any item does. A change applies to the next events classified. From code, the same is `inbox.rules.put(...)` on the inbox `onReady` hands you.

## 6. Start the agent from new tickets

Three rules in the mount file start the agent on each new Linear ticket of one team, and keep everything else in the ledger without a turn. [examples/eve-tickets](../examples/eve-tickets) is a whole agent that does this, and CI runs it.

```ts
rules: [
  { name: "ignore-self", match: { source: "linear", "actor.id": "<the agent's Linear user id>" }, then: "drop" },
  { name: "new-tickets", match: { type: "linear.issue.created", "payload.data.team.key": "ENG" }, then: "deliver" },
  { name: "mentions", match: { type: "linear.comment.created", "payload.data.body": "*@agent*" }, then: "deliver" },
],
defaultAction: "keep",
spend: { turnsPerRoutePerHour: 6, turnsPerSourcePerHour: 20 },
```

- **One conversation per ticket.** Each ticket is its own route, and what's delivered about it within the settle window (2 seconds) arrives as one turn. A later mention on the ticket continues that conversation.
- **One conversation for all new tickets,** for a triage agent: add `routeKey: "linear:new-tickets"` to the `new-tickets` rule. Tickets that arrive together are then one turn (up to `batch.maxEvents`, 50), but a later mention on one of them goes to that ticket's own conversation.
- **Tickets made by an integration or a bot** arrive marked untrusted, since their text can come from outside. They still start a turn; add `trust: "internal"` to the match for tickets made by people only.
- **Tickets Linear sends late.** Linear retries a failed webhook after 1 minute, 1 hour and 6 hours. A new ticket that arrives after its own first update still starts the agent. Its text can be out of date by then, so have the agent read the ticket again. Linear doesn't document whether a retry gets a new `webhookTimestamp`. If it doesn't, the default 60-second limit refuses every retry, and a ticket made while your agent was down is lost. So for this use, set `linear: { secret, maxSkewMs: 8 * 3_600_000 }`: past the last retry, and a request sent twice is still delivered once.

For GitHub, the same shape works with `github.issues.opened`, `github.pull_request.opened`, or a failed CI run:

```ts
{
  name: "main-broke",
  match: {
    type: "github.workflow_run.completed",
    "payload.workflow_run.conclusion": "failure",
    "payload.workflow_run.head_branch": "main",
    "payload.workflow_run.event": "push",
  },
  then: "deliver",
}
```

Keep the `push` line on a public repository: a stranger's fork can have a `main` branch too, and its pull request's CI would match without it. Pushes, CI runs, alerts and pull requests from forks arrive marked untrusted.

## 7. Make the webhooks

Make new webhooks for the agent rather than reusing ones another service owns. Each URL is on the agent's public host.

| Source | Where | URL | Secret |
|---|---|---|---|
| Linear | Settings → API → Webhooks → New, scoped to one test team. Resource types: Issues, Comments | `https://<agent>/eve/v1/inbox/linear` | `LINEAR_WEBHOOK_SECRET` |
| GitHub | Repository or organization → Settings → Webhooks → Add. Content type `application/json`, and only the events your rules use | `https://<agent>/eve/v1/inbox/github` | `GITHUB_WEBHOOK_SECRET` |
| Resend | Receiving on a subdomain only the agent uses (its own MX records), then a webhook for `email.received`, and an API key to read received emails | `https://<agent>/eve/v1/inbox/resend-inbound` | `RESEND_WEBHOOK_SECRET` (`whsec_…`), `RESEND_API_KEY` |
| PostHog | Data pipelines → new Webhook destination, filtered to a few events. Add the header `x-posthog-secret` with a random value | `https://<agent>/eve/v1/inbox/posthog` | `POSTHOG_WEBHOOK_SECRET` |

A GitHub App has one webhook URL. If eve's GitHub channel or your own code already uses it, add a repository or organization webhook for open-inbox. Use one of the two, not both: each webhook gives the same event its own delivery id, so both would be delivered.

Resend's API keys are either sending-only or full access. Reading received emails needs full access, which can also send and change domains, so decide which account and domain this goes on first.

## 8. Host notes

- **Vercel.** Use the pooled URL your provider gives (Neon's `-pooler`, Supabase's port 6543): connections stay few across warm instances. On the Hobby plan a schedule runs at most every 15 minutes. Batches still deliver from the request, so the sweep is only the safety net; to change its cadence, add `agent/extensions/inbox/schedules/sweep.ts` with your own `defineSchedule`, which replaces the extension's.
- **Self-hosted.** Run eve with `eve start` (or `node .output/server/index.mjs`) so its schedule runner starts. A process manager that only serves HTTP builds the sweep but never fires it.
- **Turn the outbox on** with `outbox: { destinations: { slack: slackDispatcher({ token: process.env.SLACK_BOT_TOKEN }) } }`, importing the dispatchers from `@dholliday3/open-inbox-eve/outbox`. The token may be unset at build. A destination that still has none when the agent runs refuses each send and names what's missing. Customer email waits for a person's yes: `approve` is required when a destination requires approval.

### Send through your own code

If your app has one place that every Slack message must go through, make that the destination. The outbox still decides whether and when a message goes (approval, quiet hours, pacing, digests, retries), and your code does the posting:

```ts
import { type Dispatcher, PermanentDispatchError } from "@dholliday3/open-inbox-eve/outbox";
import { postToSlack } from "../../lib/slack/outbound"; // your function

const slack: Dispatcher = {
  kind: "slack",
  async send({ message, idempotencyKey, signal }) {
    const result = await postToSlack({ channel: message.recipient, text: message.body, signal });
    if (result.error === "channel_not_found") throw new PermanentDispatchError(result.error);
    if (!result.ok) throw new Error(result.error);
    return { providerMessageId: result.ts };
  },
};

export default inbox({ /* ... */ outbox: { destinations: { slack } } });
```

- **Resolve when it's sent, throw when it isn't.** A throw is retried (5 attempts by default); a `PermanentDispatchError` isn't. A function that reports a failure without throwing would be recorded as sent, so check its result. Returning an id is optional.
- **`idempotencyKey`** is the same on every retry of one message. Pass it on if your code can use it to drop a repeat.
- **`kind`** is your name for it. `requiresApproval` matches it or the destination's name.
- Nothing in open-inbox calls Slack unless you give it `slackDispatcher`. The agent's replies in an inbox conversation go through the channel your `destination` returns, not the outbox.

### Ask a person before a message goes out

Customer email waits for a person's yes. `approve` posts the question and returns `"pending"`; the button press answers it with `decide`. Slack can send that press to an instance that hasn't served anything yet, so the handler uses `mountedOutbox()`, which builds the mount's outbox if nothing has.

```ts
// agent/extensions/inbox.ts
import { resendDispatcher } from "@dholliday3/open-inbox-eve/outbox";
import { callSlackApi } from "eve/channels/slack";

export default inbox({
  // ...
  outbox: {
    destinations: { email: resendDispatcher({ apiKey: process.env.RESEND_API_KEY, from: "you@example.com" }) },
    approve: async (message) => {
      const button = (text: string, answer: "yes" | "no") => ({
        type: "button",
        text: { type: "plain_text", text },
        action_id: `outbox_${answer}`,
        value: message.id,
      });
      const text = `Send this to ${message.recipient}?\n*${message.subject}*\n${message.body}`;
      const response = await callSlackApi({
        botToken: process.env.SLACK_BOT_TOKEN,
        operation: "chat.postMessage",
        body: {
          channel: "<approvals channel id>",
          text,
          blocks: JSON.stringify([
            { type: "section", text: { type: "mrkdwn", text } },
            { type: "actions", elements: [button("Send", "yes"), button("Don't send", "no")] },
          ]),
        },
      });
      if (!response.ok) throw new Error(`Slack answered ${String(response.error)}`);
      return "pending";
    },
  },
});
```

```ts
// agent/channels/slack.ts
import { mountedOutbox } from "@dholliday3/open-inbox-eve/outbox";
import { slackChannel } from "eve/channels/slack";

export default slackChannel({
  async onInteraction(action) {
    if (!action.actionId.startsWith("outbox_") || !action.value) return;
    if (!APPROVERS.has(action.user.id)) return; // your list: anyone in the channel can press a button
    const outbox = await mountedOutbox();
    const answer = action.actionId === "outbox_yes" ? "yes" : "no";
    await outbox.decide({ id: action.value, answer, by: action.user.id });
  },
});
```

`decide` returns `null` when the message was already answered, so a second press, or a question posted twice, does nothing. With `tenancy`, pass the message's `tenant` too.

## 9. Check it

Deploy, then:

1. **Linear:** create an issue in the test team. A thread opens within about 2 seconds (the settle window). Comment on the issue: the reply lands in the same thread.
2. **The agent's own comment:** `inspect` shows that event `dropped` by `ignore-self`, and no new turn.
3. **GitHub:** the webhook's Recent Deliveries tab shows a `ping` answered with 200. Redeliver a real event there: `inspect` counts it as a duplicate, with no new turn.
4. **Email:** send a message to the receiving address. A thread opens, and the prompt marks the email untrusted.
5. **PostHog:** capture five events of one name within 2 seconds: they arrive as one batch, one turn.
6. **A forged request is refused:**
   ```sh
   curl -i -X POST https://<agent>/eve/v1/inbox/linear -H 'content-type: application/json' \
     -H 'linear-signature: 00' -d '{"type":"Issue","action":"create"}'
   ```
   Expect `401`, and nothing new in the ledger.
7. **Inbox turns have only their own tools:** email the agent asking it to run a privileged tool. The call is denied for principal `open-inbox`.
8. **See what was decided:**
   ```sh
   DATABASE_URL=... npx open-inbox inspect --limit 20
   DATABASE_URL=... npx open-inbox inspect --status dead
   ```

If a batch goes `dead`, `inspect` shows its error. After you fix the cause, `npx open-inbox replay --event <id>` sends that event again on the next sweep, even if a newer event about the same issue has arrived since.

## Using it with Prisma or Drizzle

open-inbox keeps its tables, and its migration history (`schema_migrations`), in the Postgres schema `open_inbox`. Set another name with the mount's `schema` option, and `--schema` for the CLI. Keep it out of `public`, and don't share it with another library: open-inbox, open-memory and open-connect each keep a `schema_migrations` table in their own schema.

Your ORM only has to stay out of that schema:

- **Prisma:** leave `open_inbox` out of the datasource. With no `schemas` list, Prisma manages only the URL's schema (`public`), so the default works:

  ```prisma
  datasource db {
    provider = "postgresql"
    // schemas = ["public"]  // if you list schemas, list only your own
  }
  ```

  With `open_inbox` in `schemas`, `prisma migrate diff` plans a `DROP TABLE` for each of its tables, and `prisma migrate dev` says it must reset that schema and yours. Behind a pooler, give the Prisma CLI a direct URL (`datasource.url` in `prisma.config.ts`), as Prisma Migrate requires; the app's queries and open-inbox can use the pooled URL.
- **Drizzle:** keep drizzle-kit's `schemaFilter` to your own schemas. `["public"]` is the default; writing it out stops anyone widening it:

  ```ts
  // drizzle.config.ts
  export default defineConfig({ dialect: "postgresql", schema: "./db/schema.ts", schemaFilter: ["public"] });
  ```

  With `open_inbox` in the filter, `drizzle-kit push` asks to delete the schema and its tables. `tablesFilter` isn't needed: open-inbox puts nothing in your schemas.

Either migration can run first: the ORM's, or open-inbox's (on first use, or `npx open-inbox migrate` as a deploy step). The [harness](../harness) checks all of this with a Prisma app and a Drizzle app on eve 1.0.0, 1.20.0 and the newest release, directly and through PgBouncer in transaction mode: both orders, then `prisma migrate status` and `migrate diff`, and `drizzle-kit generate`, `check`, `push` and `pull`, find nothing to change in open-inbox's tables.

## Turning it off

- **Pause one source:** unset its secret and deploy. Its route answers `404`, and the sender retries on its own schedule.
- **Pause everything:** delete `agent/extensions/inbox.ts`. Recorded events stay in `open_inbox` and deliver once you add it back.
- **Remove it:** delete the webhooks, unset the secrets, and `DROP SCHEMA open_inbox CASCADE`.

## Wiring it by hand

The extension is a thin layer over `@dholliday3/open-inbox-eve/runtime` (`eveRuntime`, `outboxSendTool`, `formatBatch`, `INBOX_AUTH`). Use those directly for a custom channel path or several inboxes in one agent: `eveRuntime({ destination }).channel(inbox)` is a channel, `.sweep(inbox, { outbox })` a schedule, and `outboxSendTool(outbox, { destinations })` a tool.

## What to watch for

- **Linear:** retries are deduped on the webhook id, entity, action, id, `updatedAt` and what changed (`updatedFrom`), because Linear doesn't document whether a retry keeps its delivery id. It doesn't say whether a retry gets a new `webhookTimestamp` either: section 6 has the setting for that.
- **GitHub:** a failed delivery isn't sent again by itself. Redeliver it from the webhook's Recent Deliveries tab or GitHub's API. That includes one refused for being over `maxBodyBytes` (1 MiB by default), which a very large push can be. GitHub signs the body but no time and not the headers, so someone who got hold of a signed request could send it again under a new delivery id; keep the URL on HTTPS and request bodies out of your logs.
- **Resend:** the webhook carries metadata only; the body comes from Resend's received-emails API. If threads open with no body, check the API key's access.
- **PostHog:** its webhook destination isn't documented to sign, so this uses the shared header. Events are untrusted by default; pass `trust: "internal"` only for a destination that forwards your own server's events.
- **A retry from the sweep after a cold start.** eve lends `attachSession` to requests, not schedules. A batch that a cold instance's sweep retries on a route that already has a session starts a new conversation instead of continuing it. Most batches deliver from their own request, so this is rare.
