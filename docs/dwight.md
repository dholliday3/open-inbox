# Trying open-inbox with Dwight

These steps wire open-inbox into Dwight (`apps/dwight` in ServicePro) and check it in #dwight-lab. They are PLAN M6. Nothing here has run yet: every open-inbox test uses fake Linear, Resend and PostHog webhooks that sign like the real ones, and a lab eve agent instead of Slack. Expect the first real webhook of each kind to be the first real test of that source.

Test only in #dwight-lab (`C0CSZTVV91V`) or a DM with Dwight.

Three things in Dwight make the obvious setup unsafe, and the steps below handle each:

- **Inbox turns would run as admins.** open-inbox's default turn identity is eve's schedule principal, and `agent/lib/access.ts` maps that to `access.schedules.groups`, which is `["admins"]`: shell, files, web and Linear writes. An email from anyone would drive a turn with those tools. Step 4 gives inbox turns their own identity with almost nothing granted.
- **Linear would loop.** Dwight's Linear connection uses Daniel's API key, so Dwight's own comments arrive as a person's comments, not a bot's, and wake Dwight again. Step 4 drops events from that actor and caps turns per hour.
- **A local path dependency won't build.** `Dockerfile.dwight` installs from `apps/dwight/package.json` and the root lockfile before it copies the app, so a `link:` to a folder on a laptop fails in the image. Step 1 is your choice of how to ship the package.

## 1. Add the package

open-inbox isn't on npm, and publishing it is your call. Every option below changes the root `pnpm-lock.yaml` and `Dockerfile.dwight`, so it's a ServicePro change for you to merge, not a Dwight-only one.

1. **Vendored tarballs (no registry, no build-time secrets).** In open-inbox, run `pnpm install && pnpm -r --filter './packages/*' --filter '!@open-inbox/bench' pack --pack-destination <servicepro>/apps/dwight/vendor/open-inbox`. That writes seven `.tgz` files. Then:
   - in `apps/dwight/package.json`: `"open-inbox": "file:./vendor/open-inbox/open-inbox-0.1.0.tgz"`;
   - in the root `package.json`, a `pnpm.overrides` entry for each `@open-inbox/*` package pointing at its tarball, because the packed `open-inbox` names them by version and they aren't on npm;
   - in `Dockerfile.dwight`, `COPY apps/dwight/vendor ./apps/dwight/vendor` before `pnpm install`.
2. **A private registry** (GitHub Packages under your account). Cleaner upgrades; needs a read token at build time.
3. **A git dependency.** Needs GitHub auth inside the Docker build, and builds open-inbox there.

I'd take 1 for this test: it builds offline and is easy to delete. Updating means packing again and committing the tarballs.

Dwight already has `pg` and eve 1.16.0, which is the version open-inbox is pinned to. Check that `pnpm why eve` in `apps/dwight` shows one copy; two copies of eve split its schedule and channel registries.

## 2. Create the tables

open-inbox goes in Dwight's own Postgres, `WORKFLOW_POSTGRES_URL`, in a schema of its own (`open_inbox`). Never ServicePro's database. Use a direct connection, not PgBouncer on 6432: route locks are session advisory locks.

For deploys, migrate in `scripts/db-setup.ts`. `migrate` takes a `pg.Pool`, not the `Client` that script uses for Dwight's own tables:

```ts
import pg from "pg";
import { migrate } from "open-inbox/pg";

const pool = new pg.Pool({ connectionString: process.env.WORKFLOW_POSTGRES_URL, max: 1 });
await migrate(pool);
await pool.end();
```

By hand, from a machine that can reach Dokku's Postgres, in `apps/dwight`: `DATABASE_URL="$WORKFLOW_POSTGRES_URL" pnpm exec open-inbox migrate`. It prints which migrations it applied, or that the schema is up to date.

## 3. Make the webhooks

Make new ones for Dwight; don't reuse ServicePro's webhooks or repoint PostHog's alert webhook. Each URL is on Dwight's public host. Set each secret with `dokku config:set servicepro-dwight NAME=value`, which restarts the app.

| Source | Where | URL | Secret |
|---|---|---|---|
| Linear | Settings → API → Webhooks → New, scoped to one test team. Resource types: Issues, Comments | `https://<dwight>/eve/v1/inbox/linear` | `DWIGHT_LINEAR_WEBHOOK_SECRET` |
| Resend | Receiving on a subdomain only Dwight uses (its own MX records; not `servicepro.co`), then a webhook for `email.received`, and an API key to read received emails | `https://<dwight>/eve/v1/inbox/resend-inbound` | `DWIGHT_RESEND_WEBHOOK_SECRET` (`whsec_…`), `DWIGHT_RESEND_API_KEY` |
| PostHog | Data pipelines → new Webhook destination in a test project, filtered to a few events. Add the header `x-posthog-secret` with a random value | `https://<dwight>/eve/v1/inbox/posthog` | `DWIGHT_POSTHOG_WEBHOOK_SECRET` |

Resend's API keys are either sending-only or full access. Reading received emails needs full access, which can also send and change domains. Decide which Resend account and domain this goes on before making the key.

Start with Linear alone if you like: it's the one the "Done when" checks lean on most. A source you leave out of `sources` answers `404`.

## 4. Add the config, the access entry and two files

`config/inbox.ts`, so limits and rules live in config as Dwight's rules ask:

```ts
import pg from "pg";
import { openInbox } from "open-inbox";
import { postgres } from "open-inbox/pg";
import { linear, posthog, resendInbound } from "open-inbox/sources";
import { eveRuntime } from "open-inbox/eve";
import slack from "../agent/channels/slack.ts"; // Dwight's existing Slack channel
import { channels } from "./slack.ts";

/** Who inbox turns run as. Not eve's schedule principal, so `access.schedules` doesn't apply. */
export const INBOX_AUTH = {
  attributes: {},
  authenticator: "app",
  principalId: "open-inbox",
  principalType: "runtime",
} as const;

/** The Linear user behind Dwight's Linear key. Its events are Dwight's own, so they don't wake Dwight. */
const DWIGHT_LINEAR_ACTOR_ID = "<Daniel's Linear user id>";

const pool = new pg.Pool({ connectionString: process.env.WORKFLOW_POSTGRES_URL, max: 10 });

export const runtime = eveRuntime({
  auth: INBOX_AUTH,
  destination: () => ({ channel: slack, target: { channelId: channels.dwightLab } }),
});

export const inbox = openInbox({
  storage: postgres(pool),
  sources: [
    linear({ secret: process.env.DWIGHT_LINEAR_WEBHOOK_SECRET! }),
    resendInbound({ secret: process.env.DWIGHT_RESEND_WEBHOOK_SECRET!, apiKey: process.env.DWIGHT_RESEND_API_KEY! }),
    posthog({ secret: process.env.DWIGHT_POSTHOG_WEBHOOK_SECRET! }),
  ],
  rules: [
    { name: "ignore-bots", match: { source: "linear", actor: { isBot: true } }, then: "drop" },
    { name: "ignore-dwight", match: { source: "linear", actor: { id: DWIGHT_LINEAR_ACTOR_ID } }, then: "drop" },
    { name: "linear", match: { source: "linear" }, then: "deliver" },
    { name: "email", match: { source: "resend-inbound" }, then: "deliver" },
    { name: "posthog", match: { source: "posthog" }, then: "deliver" },
  ],
  defaultAction: "keep",
  spend: { turnsPerRoutePerHour: 6, turnsPerSourcePerHour: 20 },
  runtime,
  production: true,
});
```

- Read Dwight's env the way its other config does; `process.env` above is a placeholder.
- Add `dwightLab: "C0CSZTVV91V"` to `channels` in `config/slack.ts`.
- The `spend` numbers are a guess for a lab test, not a measurement. Over the limit, open-inbox holds the batch until the hour frees up, and `inspect` shows it waiting.
- Dropping Daniel's actor also drops Daniel's own edits in Linear. So during the test, have someone else (Tim, or a second Linear user) make the issues and comments, or give Dwight its own Linear key first.
- The rules deliver everything from the three sources so the checks below have something to see. Narrow them afterwards, for example `"payload.data.priority": 1` for urgent Linear issues.

In `config/access.ts`, add the inbox identity with one group, granted only what a triage reply needs:

```ts
  /** open-inbox's turns: outside email and webhooks, so untrusted. */
  inbox: { groups: ["inbox"] },
  // in grants: reply: ["admins", "inbox"], tickets: ["admins", "inbox"]
```

`tickets` also lets the turn write to Linear (`writes: "run"`). Leave it out until Dwight has its own Linear key, or add a read-only Linear connection for inbox turns. Then, in `groupsOf` in `agent/lib/access.ts`, before the schedule check:

```ts
  if (caller.principalId === INBOX_AUTH.principalId && caller.authenticator === INBOX_AUTH.authenticator) {
    return access.inbox.groups;
  }
```

Anything not matched there gets no groups, so a mistake here denies every tool rather than granting them. open-inbox's tests use eve's schedule principal; a custom `auth` hasn't run against real eve, and check 6 below is how you'll know it works.

Then:

```ts
// agent/channels/inbox.ts
import { inbox, runtime } from "../../config/inbox.ts";
export default runtime.channel(inbox);

// agent/schedules/inbox-sweep.ts
import { inbox, runtime } from "../../config/inbox.ts";
export default runtime.sweep(inbox);
```

Leave out the outbox and `outbox__send`: Dwight already replies in Slack threads itself. If you add an email destination later, the outbox makes customer email wait for a person's yes, and `openOutbox` refuses to start without an `approve` hook.

## 5. Check it in #dwight-lab

Deploy. open-inbox drains inside Dwight's one web process, so there's nothing else to run. Then:

1. **Linear:** as someone other than Daniel, create an issue in the test team. A thread opens in #dwight-lab within about 2 seconds (the settle window). Comment on the issue: the reply lands in the same thread. Dwight may answer with `no_reply`; the thread still shows the turn.
2. **Linear, Dwight's own comment:** if Dwight comments on the issue, `inspect` shows that event `dropped` by `ignore-dwight`, and no new turn.
3. **Email:** send a message to Dwight's receiving address. A thread opens, and the prompt marks the email untrusted.
4. **PostHog:** capture one event: it reaches its route (`posthog:<event name>`). Then capture five real events of one name within 2 seconds: they arrive as one batch, one turn. The destination's test button may resend the same event uuid, which open-inbox counts as a duplicate.
5. **A forged request is refused:**
   ```sh
   curl -i -X POST https://<dwight>/eve/v1/inbox/linear -H 'content-type: application/json' \
     -H 'linear-signature: 00' -d '{"type":"Issue","action":"create"}'
   ```
   Expect `401`, and nothing new in the ledger.
6. **Inbox turns have only their own tools:** in the email thread, ask Dwight to run a shell command. The approval policy's log shows the call denied for principal `open-inbox`.
7. **See what was decided:**
   ```sh
   DATABASE_URL="$WORKFLOW_POSTGRES_URL" pnpm exec open-inbox inspect --limit 20
   DATABASE_URL="$WORKFLOW_POSTGRES_URL" pnpm exec open-inbox inspect --status dead
   ```
   Each event shows its status, the rule that matched, and the batch it went in. Payloads stay out unless you pass `--payload`.

If a batch goes `dead`, `inspect` shows its error. After you fix the cause, `pnpm exec open-inbox replay --event <id>` sends that event again on the next sweep. Replay only takes finished events (`delivered`, `dead`, `kept` and the like), and replaying a `delivered` one starts another turn.

## Turning it off

- **Pause one source:** remove it from `sources` and deploy. Its route answers `404`, and the sender retries on its own schedule.
- **Pause everything:** remove `agent/channels/inbox.ts` and `agent/schedules/inbox-sweep.ts`. Events already recorded stay in `open_inbox` and deliver once you add them back.
- **Remove it:** also delete the webhooks in Linear, Resend and PostHog, unset the secrets with `dokku config:unset`, and `DROP SCHEMA open_inbox CASCADE` in Dwight's database.

## What to watch for

- **Linear:** retries are deduped on the webhook id, entity, action, id and `updatedAt`, because Linear doesn't document whether a retry keeps its delivery id. A comment should continue its issue's thread. If it opens a new one, either the route key is wrong or the sweep delivered the batch before any request had lent eve's session handle; `inspect --route linear:issue:<issue UUID>` shows which batches went where.
- **Resend:** the webhook carries metadata only; the body comes from Resend's received-emails API. If threads open with no body, check the API key's access.
- **PostHog:** PostHog doesn't document whether its webhook destination signs with Standard Webhooks, so this uses the shared header. If the destination's page offers signing, it's worth adding. Events are untrusted by default; pass `trust: "internal"` only for a destination that forwards your own server's events.
- **First batch after a deploy:** eve lends its handles only inside a request or the sweep, so a batch due before either waits up to a minute for the sweep.
