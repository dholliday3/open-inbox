# Trying open-inbox with Dwight

These steps wire open-inbox into Dwight (`apps/dwight` in ServicePro) and check it in #dwight-lab. They are PLAN M6. Nothing here has run yet: every open-inbox test uses fake Linear, Resend and PostHog webhooks that sign like the real ones, and a lab eve agent instead of Slack. Expect the first real webhook of each kind to be the first real test of that source.

Test only in #dwight-lab (`C0CSZTVV91V`) or a DM with Dwight.

## 1. Add the package

open-inbox isn't on npm. Build it and add it to Dwight as a local path dependency:

```sh
git clone https://github.com/dholliday3/open-inbox && cd open-inbox
pnpm install && pnpm build
cd <servicepro>/apps/dwight && pnpm add <path to open-inbox>/packages/open-inbox
```

Dwight already has `pg` and eve 1.16.0, which is the version open-inbox is pinned to.

## 2. Create the tables

open-inbox goes in Dwight's own Postgres, `WORKFLOW_POSTGRES_URL`, in a schema of its own (`open_inbox`). Never ServicePro's database. Use a direct connection, not PgBouncer on 6432: route locks are session advisory locks.

```sh
DATABASE_URL="$WORKFLOW_POSTGRES_URL" npx open-inbox migrate
```

For deploys, call `migrate(pool)` from `open-inbox/pg` in `scripts/db-setup.ts`, next to Dwight's own setup.

## 3. Get three new webhook secrets

Make new ones for Dwight; don't reuse ServicePro's webhooks or repoint PostHog's alert webhook. Each URL is on Dwight's public host.

| Source | Where | URL | Secret goes in |
|---|---|---|---|
| Linear | Settings → API → Webhooks → New. Resource types: Issues, Comments | `https://<dwight>/eve/v1/inbox/linear` | `DWIGHT_LINEAR_WEBHOOK_SECRET` |
| Resend | Receiving on a domain Dwight can own (MX records), then a webhook for `email.received`. Also an API key that can read received emails | `https://<dwight>/eve/v1/inbox/resend-inbound` | `DWIGHT_RESEND_WEBHOOK_SECRET` (`whsec_…`), `DWIGHT_RESEND_API_KEY` |
| PostHog | Data pipelines → new Webhook destination, filtered to the events you want. Add the header `x-posthog-secret` with a random value | `https://<dwight>/eve/v1/inbox/posthog` | `DWIGHT_POSTHOG_WEBHOOK_SECRET` |

Start with Linear alone if you like: it's the one the "Done when" checks lean on most. A source you leave out of `sources` refuses its route.

## 4. Add the config and three files

`config/inbox.ts`, so limits and rules live in config as Dwight's rules ask:

```ts
import pg from "pg";
import { openInbox } from "open-inbox";
import { postgres, postgresOutbox } from "open-inbox/pg";
import { linear, posthog, resendInbound } from "open-inbox/sources";
import { openOutbox, slackDispatcher } from "open-inbox/outbox";
import { eveRuntime } from "open-inbox/eve";
import slack from "../agent/channels/slack.ts"; // Dwight's existing Slack channel

const DWIGHT_LAB = "C0CSZTVV91V";
const pool = new pg.Pool({ connectionString: process.env.WORKFLOW_POSTGRES_URL, max: 10 });

export const runtime = eveRuntime({
  destination: () => ({ channel: slack, target: { channelId: DWIGHT_LAB } }),
});

export const inbox = openInbox({
  storage: postgres(pool),
  sources: [
    linear({ secret: process.env.DWIGHT_LINEAR_WEBHOOK_SECRET! }),
    resendInbound({ secret: process.env.DWIGHT_RESEND_WEBHOOK_SECRET!, apiKey: process.env.DWIGHT_RESEND_API_KEY! }),
    posthog({ secret: process.env.DWIGHT_POSTHOG_WEBHOOK_SECRET! }),
  ],
  rules: [
    { name: "ignore-bot-edits", match: { source: "linear", actor: { isBot: true } }, then: "drop" },
    { name: "linear", match: { source: "linear" }, then: "deliver" },
    { name: "email", match: { source: "resend-inbound" }, then: "deliver" },
    { name: "posthog", match: { source: "posthog" }, then: "deliver" },
  ],
  defaultAction: "keep",
  runtime,
  production: true,
});

export const outbox = openOutbox({
  storage: postgresOutbox(pool),
  destinations: { slack: slackDispatcher({ token: process.env.SLACK_BOT_TOKEN! }) },
});
```

Read Dwight's env the way its other config does; `process.env` above is a placeholder. The rules deliver everything from the three sources so the checks below have something to see; narrow them afterwards (for example `payload: { data: { priority: 1 } }` for urgent Linear issues).

Then:

```ts
// agent/channels/inbox.ts
import { inbox, runtime } from "../../config/inbox.ts";
export default runtime.channel(inbox);

// agent/schedules/inbox-sweep.ts
import { inbox, outbox, runtime } from "../../config/inbox.ts";
export default runtime.sweep(inbox, { outbox });
```

Leave out `outbox__send` until the inbox works; Dwight already replies in Slack threads itself. If you add an email destination later, the outbox makes customer email wait for a person's yes, and `openOutbox` refuses to start without an `approve` hook.

Inbox turns run as eve's `appAuth`. Decide in `config/access.ts` which capabilities that identity gets; for this check it only needs to read Linear and reply in Slack.

## 5. Check it in #dwight-lab

Deploy. open-inbox drains inside Dwight's one web process, so there's nothing else to run. Then:

1. **Linear:** create an issue. A thread opens in #dwight-lab within about 2 seconds (the settle window). Comment on the issue: the reply lands in the same thread.
2. **Email:** send a message to Dwight's receiving address. A thread opens, and Dwight's prompt marks the email untrusted.
3. **PostHog:** send one test event from the destination's page: it reaches its route (`posthog:<event name>`). Send five quickly: they arrive as one batch, one turn.
4. **A forged request is refused:**
   ```sh
   curl -i -X POST https://<dwight>/eve/v1/inbox/linear -H 'content-type: application/json' \
     -H 'linear-signature: 00' -d '{"type":"Issue","action":"create"}'
   ```
   Expect `401`, and nothing new in the ledger.
5. **See what was decided:**
   ```sh
   DATABASE_URL="$WORKFLOW_POSTGRES_URL" npx open-inbox inspect --limit 20
   DATABASE_URL="$WORKFLOW_POSTGRES_URL" npx open-inbox inspect --status dead,failed
   ```
   Each event shows its status, the rule that matched, and the batch it went in. Payloads stay out unless you pass `--payload`.

If a batch fails, `inspect` shows the error on the batch. After you fix the cause, `npx open-inbox replay --event <id>` sends it again on the next sweep.

## What to watch for

- **Linear:** retries are deduped on the webhook id, entity, action, id and `updatedAt`, because Linear doesn't document whether a retry keeps its delivery id. A comment should continue its issue's thread; if it opens a new one, the route key is wrong.
- **Resend:** the webhook carries metadata only; the body comes from Resend's received-emails API in `enrich`. If threads open with no body, check the API key's access.
- **PostHog:** whether PostHog signs with Standard Webhooks isn't documented by PostHog, so this uses the shared header. Events are untrusted by default; pass `trust: "internal"` only for a destination that forwards your own server's events.
- **First batch after a deploy:** eve lends its handles only inside a request or the sweep, so a batch due before either waits up to a minute for the sweep.
