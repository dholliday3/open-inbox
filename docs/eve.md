# Wiring open-inbox into an eve agent

These steps add open-inbox to an eve agent: tables in the agent's Postgres, a channel that takes webhooks, and a schedule that sweeps. Every open-inbox test uses fake Linear, Resend and PostHog webhooks that sign like the real ones and a lab eve agent instead of Slack, so expect the first real webhook of each kind to be the first real test of that source.

Four things in a typical eve agent make the obvious setup unsafe or break it. The steps below handle each:

- **Inbox turns can run with too much power.** open-inbox's default turn identity is eve's schedule principal. If your agent maps that principal to an admin group, an email from anyone drives a turn with admin tools. Step 4 gives inbox turns their own identity.
- **The build has no secrets.** eve loads channel and schedule modules during `eve build`. A source built without its secret throws, so step 4 builds the inbox on first use and adds a source only when its secret is set.
- **The agent's own actions come back as events.** If the agent writes to Linear with a person's API key, its comments arrive as that person's comments, not a bot's, and wake it again. Step 4 drops events from that actor and caps turns per hour.
- **A local path dependency won't build in an image.** Ship the package as packed tarballs, a private registry, or a git dependency (step 1).

## 1. Add the package

open-inbox isn't on npm. To use it before it is, pack it:

```sh
pnpm install && pnpm build
pnpm -r --filter './packages/*' --filter '!@open-inbox/bench' pack --pack-destination /abs/path/to/your-app/vendor/open-inbox
```

Build first, because each package ships only `dist`, and give an absolute path, because `pack` runs inside each package's folder. Then depend on `file:./vendor/open-inbox/open-inbox-0.1.0.tgz`, and add a `pnpm.overrides` entry for each `@open-inbox/*` package pointing at its tarball, because the packed `open-inbox` names them by version. Copy the `vendor` folder into your image before `pnpm install`.

Check that `pnpm why eve` shows one copy; two copies of eve split its schedule and channel registries.

## 2. Create the tables

open-inbox goes in the agent's own Postgres, in a schema of its own (`open_inbox`). A direct or pooled URL both work, transaction-mode poolers included: route locks are lease rows.

Migrate in your database setup script. `migrate` takes a `pg.Pool`, not a `Client`:

```ts
import pg from "pg";
import { migrate } from "open-inbox/pg";

const pool = new pg.Pool({ connectionString: url, max: 1 });
await migrate(pool);
await pool.end();
```

By hand: `DATABASE_URL=... pnpm exec open-inbox migrate`. It prints which migrations it applied, or that the schema is up to date.

## 3. Make the webhooks

Make new webhooks for the agent rather than reusing ones another service already owns. Each URL is on the agent's public host.

| Source | Where | URL | Secret |
|---|---|---|---|
| Linear | Settings → API → Webhooks → New, scoped to one test team. Resource types: Issues, Comments | `https://<agent>/eve/v1/inbox/linear` | `LINEAR_WEBHOOK_SECRET` |
| Resend | Receiving on a subdomain only the agent uses (its own MX records), then a webhook for `email.received`, and an API key to read received emails | `https://<agent>/eve/v1/inbox/resend-inbound` | `RESEND_WEBHOOK_SECRET` (`whsec_…`), `RESEND_API_KEY` |
| PostHog | Data pipelines → new Webhook destination, filtered to a few events. Add the header `x-posthog-secret` with a random value | `https://<agent>/eve/v1/inbox/posthog` | `POSTHOG_WEBHOOK_SECRET` |

Resend's API keys are either sending-only or full access. Reading received emails needs full access, which can also send and change domains, so decide which account and domain this goes on first.

A source whose secret isn't set is left out, and its route answers `404`.

## 4. Add the config and two files

Give inbox turns their own identity, and map it in your access code to a group granted only what inbox turns need (for example, replying in the thread):

```ts
export const INBOX_AUTH = {
  attributes: {},
  authenticator: "app",
  principalId: "open-inbox",
  principalType: "runtime",
} as const;
```

Map anything unmatched to no groups, so a mistake denies every tool rather than granting them. A custom `auth` is passed through eve's cross-channel send as is.

Build the inbox on first use, because the image build has none of the secrets:

```ts
import pg from "pg";
import { openInbox, type Inbox, type SourcePack } from "open-inbox";
import { postgres } from "open-inbox/pg";
import { linear, posthog, resendInbound } from "open-inbox/sources";
import { eveRuntime } from "open-inbox/eve";
import slack from "#channels/slack.ts";
import { INBOX_AUTH } from "./access.ts";

/** The Linear user behind the agent's Linear key. Its events are the agent's own. */
const AGENT_LINEAR_ACTOR_ID = "<linear user id>";

export const runtime = eveRuntime({
  auth: INBOX_AUTH,
  destination: () => ({ channel: slack, target: { channelId: "<inbox channel id>" } }),
});

function sources(env: NodeJS.ProcessEnv): SourcePack[] {
  const packs: SourcePack[] = [];
  if (env.LINEAR_WEBHOOK_SECRET) packs.push(linear({ secret: env.LINEAR_WEBHOOK_SECRET }));
  if (env.RESEND_WEBHOOK_SECRET && env.RESEND_API_KEY) {
    packs.push(resendInbound({ secret: env.RESEND_WEBHOOK_SECRET, apiKey: env.RESEND_API_KEY }));
  }
  if (env.POSTHOG_WEBHOOK_SECRET) packs.push(posthog({ secret: env.POSTHOG_WEBHOOK_SECRET }));
  return packs;
}

let built: Inbox | undefined;

export function inbox(): Inbox {
  built ??= openInbox({
    storage: postgres(new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 10 })),
    sources: sources(process.env),
    rules: [
      { name: "ignore-bots", match: { source: "linear", actor: { isBot: true } }, then: "drop" },
      { name: "ignore-self", match: { source: "linear", actor: { id: AGENT_LINEAR_ACTOR_ID } }, then: "drop" },
      { name: "linear", match: { source: "linear" }, then: "deliver" },
      { name: "email", match: { source: "resend-inbound" }, then: "deliver" },
      { name: "posthog", match: { source: "posthog" }, then: "deliver" },
    ],
    defaultAction: "keep",
    spend: { turnsPerRoutePerHour: 6, turnsPerSourcePerHour: 20 },
    runtime,
    production: true,
  });
  return built;
}
```

- `openInbox` refuses to start with no sources, so set at least one secret before deploying; until then every inbox request fails with that error and nothing else in the agent is affected.
- The `spend` numbers are a guess for a lab test, not a measurement. Over the limit, open-inbox holds the batch until the hour frees up, and `inspect` shows it waiting.
- The rules deliver everything from the three sources so there is something to see. Narrow them afterwards, for example `"payload.data.priority": 1` for urgent Linear issues.

Then:

```ts
// agent/channels/inbox.ts
import { inbox, runtime } from "../../config/inbox.ts";

export default runtime.channel({ handle: (request, options) => inbox().handle(request, options) });

// agent/schedules/inbox-sweep.ts
import { inbox, runtime } from "../../config/inbox.ts";

export default runtime.sweep({ sweep: () => inbox().sweep() });
```

**Don't work an inbox thread with admin tools.** A person's reply in one of these threads runs with that person's tools, and the thread's history includes the email or webhook that started it, so an instruction hidden in that email can reach a powerful turn. If you add an email destination, the outbox makes customer email wait for a person's yes, and `openOutbox` refuses to start without an `approve` hook.

## 5. Check it

Deploy. open-inbox drains inside the agent's web process, so there's nothing else to run. Then:

1. **Linear:** create an issue in the test team. A thread opens within about 2 seconds (the settle window). Comment on the issue: the reply lands in the same thread.
2. **The agent's own comment:** `inspect` shows that event `dropped` by `ignore-self`, and no new turn.
3. **Email:** send a message to the receiving address. A thread opens, and the prompt marks the email untrusted.
4. **PostHog:** capture five events of one name within 2 seconds: they arrive as one batch, one turn.
5. **A forged request is refused:**
   ```sh
   curl -i -X POST https://<agent>/eve/v1/inbox/linear -H 'content-type: application/json' \
     -H 'linear-signature: 00' -d '{"type":"Issue","action":"create"}'
   ```
   Expect `401`, and nothing new in the ledger.
6. **Inbox turns have only their own tools:** email the agent asking it to run a privileged tool. The call is denied for principal `open-inbox`.
7. **See what was decided:**
   ```sh
   DATABASE_URL=... pnpm exec open-inbox inspect --limit 20
   DATABASE_URL=... pnpm exec open-inbox inspect --status dead
   ```
   Each event shows its status, the rule that matched, and its batch. Payloads stay out unless you pass `--payload`.

If a batch goes `dead`, `inspect` shows its error. After you fix the cause, `pnpm exec open-inbox replay --event <id>` sends that event again on the next sweep.

## Turning it off

- **Pause one source:** remove it from `sources` and deploy. Its route answers `404`, and the sender retries on its own schedule.
- **Pause everything:** remove the channel and schedule files. Recorded events stay in `open_inbox` and deliver once you add them back.
- **Remove it:** delete the webhooks, unset the secrets, and `DROP SCHEMA open_inbox CASCADE`.

## What to watch for

- **Linear:** retries are deduped on the webhook id, entity, action, id and `updatedAt`, because Linear doesn't document whether a retry keeps its delivery id.
- **Resend:** the webhook carries metadata only; the body comes from Resend's received-emails API. If threads open with no body, check the API key's access.
- **PostHog:** its webhook destination isn't documented to sign, so this uses the shared header. Events are untrusted by default; pass `trust: "internal"` only for a destination that forwards your own server's events.
- **First batch after a deploy:** eve lends its handles only inside a request or the sweep, so a batch due before either waits up to a minute for the sweep.
