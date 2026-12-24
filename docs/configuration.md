# Configuring and extending

open-inbox is a library. The app owns:
- its database and secrets;
- its sources, rules and destinations;
- every policy that's a matter of taste.

open-inbox owns only the rules that keep events safe and exactly-once.

## 1. Library rules

- **Everything is passed in.**
  - No environment variables are read, no global state is kept, and nothing is a singleton.
  - Secrets, storage, clock, ids, logger and models come in as options.
- **No network in `core`.** Only source packs (in `enrich`), dispatchers and runtime adapters talk to the outside, and only when the app passes them in.
- **Works with no model.** Rules, routing, batching and the outbox are deterministic. Triage is an optional hook.
- **Options are checked at construction,** with one error naming every bad field.
- **Every option is documented here,** with its default and the default's source (`docs/defaults.md` for measured ones).
- **Semver, ESM, typed, tree-shakable subpaths.** The same rules as open-connect and open-memory.

## 2. What you can't turn off

1. **Every source verifies a signature over the raw body.** `allowUnsigned` exists for local development and is refused when `production: true`.
2. **The ledger is written before a request is acknowledged,** and an event is recorded once per `(tenant, source, sourceEventId)`.
3. **One drain per route key at a time.**
4. **Tenants never mix:** every query and lock includes the tenant.
5. **Untrusted events are labelled as untrusted** when they reach the runtime. A hook may mark an event untrusted, never trusted.
6. **Every decision is recorded:** drop, keep, ignore, deliver, fail, send and hold, with the rule or reason.

## 3. Options

| Option | Default | What it does |
|---|---|---|
| `storage` | **required** | `postgres(pool, { schema, lockLeaseMs })` (create the tables with `migrate(pool, { schema })`; route locks are lease rows, so any pooler works and a delivery holds no connection), `memoryStorage()`, or your own `Storage` |
| `sources` | **required** | Source packs, each with its own secrets and options |
| `runtime` | **required** | `eveRuntime(...)` or `callbackRuntime(fn)` |
| `rules` | `[]` | Ordered rules in code; first match wins. Stored rules (below) run after them |
| `defaultAction` | `"keep"` | What happens to an event no rule matches: `"deliver"`, `"keep"` or `"drop"`. "Keep" records it without a turn, which is the start-quiet default |
| `triage` | none | `(event, ctx) → { action: "deliver" \| "ignore", urgency?, reason }`. Unsure must return `deliver` |
| `routeKey` | the source pack's default | `(event) → string`. A rule can override it per event. A key over 1,024 bytes (unmeasured: Postgres refuses an index row of about 2.7 KB) is stored as its first 200 characters and a hash |
| `batch.settleMs` | 2,000 ms (the earlier engine's `INBOX_BATCH_MS`; docs/defaults.md has the load test) | Wait this long after the last event on a route before delivering |
| `batch.maxWaitMs` | 30,000 ms, unmeasured | Deliver even if events keep arriving |
| `batch.maxEvents` | 50, unmeasured | Split a batch bigger than this |
| `retry` | 5 attempts with backoff (the earlier engine's outbox engine) | For delivery and dispatch |
| `spend.turnsPerRoutePerHour`, `spend.turnsPerSourcePerHour` | none (off) | Hold and later batch events beyond these. An event with `urgency: "high"` skips the caps, and `triage` can set that, so a stranger whose text talks triage into "urgent" gets past them. The source budget spans routes, so batches are counted under a per-tenant spend lock while it is set |
| `tenancy` | off | `{ from: (req) => tenantId }` to turn it on |
| `production` | **required** | Refuses `allowUnsigned` when true |
| `redact` | none | `(event) → event` before storage |
| `maxBodyBytes` | 1 MiB, unmeasured | A bigger webhook body is refused with `too_large` before it is verified |
| `leases.classifyMs` | 30 s, unmeasured | How long a classify claim lasts before the sweep may take it over |
| `triageTimeoutMs` | 10 s, unmeasured | A slower triage counts as unsure, so the event is delivered |
| `enrichTimeoutMs` | 10 s, unmeasured | A slower `enrich` fails, and classify retries the event |
| `deliveryTimeoutMs` | 60 s, unmeasured | A slower delivery is treated as failed and retried with the same batch id |
| `autoDrain` | `true` | Classify and drain in the same process after `handle` acknowledges. With `false`, only `process`, `drain` and `sweep` do work |
| `serverless` | `false` | For hosts that freeze a function after it responds (Vercel). `handle` waits out the settle window inside the request's `waitUntil` instead of arming timers; a route still settling after `maxWaitMs + settleMs` goes to the sweep |
| `clock`, `ids`, `logger` | system clock, random ids, silent | For tests and logging |

**Nothing is deleted yet.** Events with their payloads (email bodies included), batches and outbox messages stay in the schema until you delete them, and there's no retention option. Keep a field out for good with `redact`. To clear old payloads, blank them rather than deleting the rows, which are also the record that stops a resent event from being delivered twice:

```sql
update open_inbox.events set payload = '{}'
where status in ('dropped', 'kept', 'ignored', 'stale', 'delivered', 'dead')
  and received_at < now() - interval '30 days' and payload <> '{}';
```

### Source packs

Each pack comes from `@dholliday3/open-inbox/sources`. A `secret` is required unless `allowUnsigned: true`, which production refuses. With tenancy, `secret` can be a map of tenant to secret; a request for a tenant missing from the map is refused with `tenant_mismatch`.

| Pack | Options and defaults |
|---|---|
| `linear` | `secret`; `maxSkewMs` 60,000 (Linear's documented window). Events route by the issue's id, so a renamed or moved issue stays on one route. Only a person's change is `internal`; a bot's or a change with no actor is `untrusted`. The dedupe key is the webhook id, entity, action and id, and for a change also `updatedAt` and a hash of `updatedFrom` (Linear doesn't move `updatedAt` for every change), so a retry under a new `Linear-Delivery` is kept once; whether Linear refreshes `updatedAt` on a retry isn't documented and is unverified against Linear. An update older than one already seen is `stale`; a created issue never is, so a late webhook for a new ticket still counts |
| `github` | `secret`. Reads `X-Hub-Signature-256` and never the older SHA-1 header. Types are GitHub's own names, `github.<event>.<action>`: `github.issues.opened`, `github.pull_request_review.submitted`, `github.push`. The dedupe key is `X-GitHub-Delivery`, which a redelivery keeps. Routes: a pull request with its comments, reviews, workflow runs and checks is `github:pull_request:<repository id>#<number>`; an issue is `github:issue:<repository id>#<number>`; a push, and a workflow run on the default branch or for no single pull request, is `github:branch:<repository id>:<branch>`; a pushed tag is `github:tag:<repository id>:<tag>`, though its workflow run counts as a branch of that name; other checks are `github:check_suite:<id>`, and `workflow_job` is `github:workflow_run:<run id>`. Everything else (alerts, stars, labels, commit statuses) shares `github:repo:<repository id>`, or `github:org:<id>` with no repository: give a rule its own `routeKey` if you deliver those. Rules can match `payload.identifier` (`acme/shop#12`). `internal` only when a person triggered it and everything written in it is by a person who is an owner, member or collaborator (`author_association`); a push, a CI run, a release, a pull request from a fork, and anything by a bot or posted by an app through a person's account is `untrusted`. The payload is kept without GitHub's API links, clone and avatar URLs, and nested `node_id`s (an issue, pull request, comment or thread keeps its own): about a quarter of the size on GitHub's example payloads. A `ping` is answered and not recorded. GitHub's payloads can reach 25 MB; one over `maxBodyBytes` is refused |
| `resendInbound` | `secret` (`whsec_...`); `apiKey` **required** (read received emails, sent only in `Authorization`); `trustedDomains` `[]` (exact sender domains; trusted mail turns untrusted in `enrich` unless DMARC passes and the From header's domain matches); `fetch` global; `maxEmailBytes` 1 MiB (unmeasured: a guess at a large text email; bigger mail is stored untrusted with `emailTooLarge` and no body); `maxSkewMs` 300,000 (Svix libraries' tolerance). The text body is kept and the html dropped when both exist. A reply joins its thread's route by `References`, which an outside sender can write, so treat a thread's route as a grouping, not as proof the mail belongs there; the mail itself stays untrusted |
| `posthog` | `secret`; `signing` `"header"` (the secret in a header you add to the destination) or `"standard-webhooks"` (`secret` is a `whsec_...`); `header` `x-posthog-secret` (our name: PostHog documents no signing of its own); `routeKey` `posthog:<event>`; `trust` `"untrusted"` (raise to `"internal"` only for a destination that sends your own alerts, since a project's events can come from anyone's browser); `maxSkewMs` 300,000 |
| `standardWebhooks` | `name` **required**; `secret` (`whsec_...`); `toEvent` (may lower trust, never raise it); `trust` `"untrusted"`; `routeKey`; `maxSkewMs` 300,000 |
| `timer` | `name` `timer`; `routeKey`. Refuses HTTP; build events with `pack.occurrence(schedule, at)` and `inbox.ingest`. Pass the scheduled slot time as `at`, not the time the job ran, so a retried run dedupes onto the same event |

### Rules

A rule is `{ name, match, then, routeKey?, urgency?, tenant? }`; `then` is `deliver`, `keep` or `drop`. `match` maps field paths to values, and every key must match. Paths: `source`, `type`, `subject`, `trust`, `urgency`, `tenant`, `actor.<field>`, `payload.<path>`. A value matches when the field equals it; a list matches any of its items; `"text*"` matches a prefix, `"*text*"` matches text that contains it (case matters), and `"*"` alone any text. A path through a list matches if any item does: `"payload.data.labels.name": "agent"` matches an issue with that label; a number still indexes (`"payload.items.0.id"`). Before stored rules, `"*text*"` meant a prefix starting with a literal `*`; a code rule that relied on that now matches more. In code, `match` and `routeKey` can also be functions.

Rules see the event as it arrived, before `enrich`: they can't match an email's body or headers (`payload.email.*`), which are fetched after them. When `enrich` marks an event untrusted, the rules decide again with `trust: "untrusted"`, and that decision counts. When `enrich` fails `retry.attempts` times, the event goes on as untrusted without it; if the rules then keep or drop it, it's dead-lettered with `reason: "enrich_failed"` instead, so an outage at Resend doesn't file your team's mail as forged. Replay it once the provider is back.

**Stored rules** live in Postgres and change without a deploy:

- `inbox.rules.put({ name, match, then, position, routeKey?, urgency? }, { tenant? })` adds or replaces by name; `inbox.rules.list()` and `inbox.rules.remove(name)` do the rest. The CLI has `open-inbox rules list | set '<json>' | remove --name <name>`.
- They're plain data: no functions, no `tenant` field (the tenant is the call's), at most 16 KB and 32 levels deep. A row that isn't a valid rule (written by hand, or by another version) is skipped with a warning.
- They run **after** the rules in code, in `position` order (ties by name), then the default. So keep guards that must always hold in code (drop the agent's own events, drop bots) and the routing you want to change in storage.
- A change applies to events classified from then on; each classify pass reads them once per tenant. Events already decided stay decided; `replay` runs them again.

### Outbox

`openOutbox(options)` from `@dholliday3/open-inbox/outbox`. `outbox.send(...)` only enqueues, once per `(tenant, idempotencyKey)`; `outbox.dispatch()` and `outbox.sweep()` run the policies and send. Run `sweep` on a schedule (the eve adapter's sweep does).

| Option | Default | What it does |
|---|---|---|
| `storage` | **required** | `postgresOutbox(pool, { schema })` from `@dholliday3/open-inbox/pg` (the `outbox` tables `migrate` makes; `lockLeaseMs`, default 30 s and unmeasured, is how long a dead process leaves a recipient busy; keep the processes' clocks in sync, since claims are timed by them), `memoryOutboxStorage()` for tests, or your own `OutboxStorage` (its doc comments are the contract, and `testing/conformance` checks it) |
| `destinations` | **required** | Named dispatchers, e.g. `slack: slackDispatcher({ token })`, `email: resendDispatcher({ apiKey, from })`, `hooks: webhookDispatcher({ url, secret })`. Their settings may be unset, as they are during a build; `send` then refuses that destination and names what's missing, and what was queued for it before waits, with no attempt used, until they're set. Or your own `{ kind, send }`, to send through the app's code ([eve.md](eve.md#send-through-your-own-code)): resolving means sent, throwing means retry, `PermanentDispatchError` means don't |
| `requiresApproval` | `["email"]` | Destination names or dispatcher kinds that wait for a person's yes |
| `approve` | none; **required** if any configured destination requires approval | `(message) → Promise<"yes" \| "no" \| "pending">`. See "Approval" below |
| `quietHours` | none | `[{ destination?, recipient?, timeZone, start, end }]`: an IANA zone and local hours; `end < start` ends the next day. The most specific rule wins |
| `pacing` | 1 per 15 minutes per recipient (the earlier engine's `pacingMs`), unmeasured | `{ messages, perMs }`, or `false` to turn pacing and digests off |
| `digestAfterMs` | 1 hour (the earlier engine's), unmeasured | Over-pace messages wait this long from the first one held, then go as one digest |
| `startQuiet` | 5 a day for the first 14 days of a destination and recipient, unmeasured | `{ perDay, days }` or `false`: the article's "start quiet and earn attention" |
| `beforeSend` | none | `(message) → message or Refusal`: the app's own checks. It may change `body` and `subject` |
| `formatDigest` | bodies joined by a blank line | `(messages) → { body, subject, meta }` |
| `retry` | 5 attempts with backoff (the earlier engine's outbox engine) | `{ attempts, baseMs, maxMs }`; then the dead letter |
| `leaseMs` | 60 s, unmeasured | How long a claim lasts before another process may take the message over |
| `sendTimeoutMs` | 30 s or half of `leaseMs`, whichever is less, unmeasured | How long one dispatcher call may run. It must be under `leaseMs`, so no one else claims a message mid-send. The dispatcher's `signal` aborts then, and the send is retried |
| `tenancy` | `false` | When `true`, every call names its tenant |
| `clock`, `ids`, `logger` | system clock, random ids, silent | For tests and logging. Logs carry ids, destinations, statuses and reasons; never bodies, recipients or keys |

**Policies run in this order:** `beforeSend` → approval → quiet hours → pacing and digest → start-quiet budget → dispatch. Every decision is written on the row: `sent`, `held` (with `reason` and `notBefore`), `refused`, `waiting_approval`, `declined`, `merged`, `failed`, `dead`. `beforeSend` and approval run once per message, unless they throw: then the message waits with `reason: "check_failed"` and is checked again, up to `retry.attempts` times, and then dead-letters. `formatDigest` throwing does the same to the digest's messages. A message whose process stops during every send or every ask is dead-lettered at the same limit, with `reason: "retries_exhausted"`. Quiet hours and the start-quiet budget are checked every time a message comes due, retries included. `urgency: "high"` and approved messages skip pacing and digests, not the other policies.

**Digests.** A message to a recipient who had `pacing.messages` messages in the last `pacing.perMs`, or who already has a digest waiting, is held with `reason: "pacing"` until the first held message plus `digestAfterMs`. All of them come due together and go as one `kind: "digest"` row; the members become `merged` and point to it. Messages a person approved never go into a digest, since they approved those words alone.

**Approval.** `approve` answers `"yes"` (send), `"no"` (declined for good) or `"pending"`. Pending parks the message in `waiting_approval` with its final body, and nothing sends it until the app calls `outbox.decide({ tenant, id, answer: "yes" | "no", by })`, for example when a person answers in Slack or eve's human-in-the-loop resumes. A yes queues the message and dispatches it at once; a second answer returns `null`. A `decide` that lands while `approve` is still running counts, even if `approve` then throws, and so does one that lands after it threw, before it's called again. There is no timeout: an unanswered message waits.

`approve` can be called more than once for one message: when it throws before anyone has answered, and when the process stops while it runs. So make it safe to repeat, for example by posting one question per `message.id` and updating it the second time. An `approve` that waits for the person itself is fine: its claim is renewed while it runs.

**Idempotency.** `idempotencyKey` is up to 256 characters. Sending again with the same key and the same content returns the first message; with other content it's refused. Dispatchers get `providerKey(message)`, a SHA-256 of the tenant and key, the same on every retry. Resend gets it as the `Idempotency-Key` header, which Resend keeps for 24 hours; a webhook gets a `webhook-id` made from it. Slack takes no key, so a lost Slack response can mean a repeat post.

### eve extension

`inbox({...})` from `@dholliday3/open-inbox-eve`, in `agent/extensions/<name>.ts`. It takes these, and every inbox option above except `runtime`, `production` (always true), `autoDrain`, `clock` and `ids`. A name it doesn't know is refused, so a misspelt `spend` can't leave you without a cap; [eve.md](eve.md) walks through it.

| Option | Default | What it does |
|---|---|---|
| `databaseUrl` | none | The agent's Postgres. Read on the first request, so it may be unset at build |
| `pool` | built from `databaseUrl` | A `pg.Pool` you already have |
| `poolMax` | 3, unmeasured (a request, its drain, the sweep; lease locks hold no connection) | Connections in the pool it builds |
| `storage` | Postgres | Another `Storage`, for tests; skips `migrate` |
| `schema` | `open_inbox` | |
| `migrate` | `true` | Create or upgrade the tables on the first request |
| `sources` | **required** | `{ linear, github, resendInbound, posthog, standardWebhooks: [...], custom: () => packs }`. Each takes its pack's options; one whose `secret` (or Resend's `apiKey`) isn't set is left out |
| `destination` | **required** | As in the adapter below |
| `auth` | `INBOX_AUTH`, principal `open-inbox` | Who inbox turns run as |
| `serverless` | `true` | As in the inbox options; right on Vercel and harmless on a long-running host |
| `outbox` | none | The outbox's options without `storage` (Postgres by default) or `logger` (the mount's by default), plus `toolDestinations` and `allowUrgent` for the `send` tool |
| `onReady` | none | `({ inbox, outbox }) => void`, once either is built, on the process's first request, sweep or send. `inbox` is null when no source has its secret set |

`mountedOutbox()` from `@dholliday3/open-inbox-eve/outbox` gives your own channels the mount's outbox, for example to answer an approval ([eve.md](eve.md) has the button). It builds the outbox if nothing in the process has yet.

The channel path (`/eve/v1/inbox/:source`) and the sweep's cadence (every minute) are fixed, since eve reads them at build. Override the sweep with `agent/extensions/<name>/schedules/sweep.ts`.

### eve adapter

| Option | Default | What it does |
|---|---|---|
| `destination` | **required** | `(route, events) → { channel, target }` for a new conversation, e.g. a Slack thread in an inbox channel |
| `auth` | the schedule's `appAuth`, else eve's app principal | Who the turn runs as |
| `turnPolicy` | `"queue"`; `"steer"` if any event is urgent | `({ batch, events, route }) → "queue" \| "steer"`: how a batch treats a running turn |
| `format` | built-in | `({ batch, events, route }) → message`: how events read to the model. The built-in one labels each event's trust and fences untrusted payloads in a random tag the model is told not to obey |
| `sweepCron` | every minute | The sweep schedule (five fields) |
| `channelPath` | `/eve/v1/inbox` | Where the source routes are mounted; must start with `/eve/v1/` |

```ts
const eve = eveRuntime({ destination: (route) => ({ channel: slack, target: { channelId: "C0..." } }) });
export const inbox = openInbox({ ..., runtime: eve });
// agent/channels/inbox.ts
export default eve.channel(inbox);
// agent/schedules/inbox-sweep.ts
export default eve.sweep(inbox, { outbox });
// agent/tools/outbox__send.ts
export default outboxSendTool(outbox, { destinations: ["slack"] });
```

**Delivery.** A route with no session starts one with `to(channel, target).send`. A route with a session continues it by id. The idempotency key is `open-inbox:<tenant>:<batch id>`, so a retried batch is one turn. A session eve reports as stranded or ended is ended (if stranded) and replaced by a new one, once, and the batch isn't failed for it.

**Handles.** eve lends `to` and `attachSession` only inside a request or a schedule run. The channel's routes and the sweep schedule bind them, and timer-driven drains in the same process reuse them. Until the first inbox request or sweep after a restart, a batch waits with `EveNotBoundError` and is tried again every `retry.baseMs` without using up an attempt, so mount the sweep: it runs every minute. eve lends `attachSession` only to requests, so a route with a session whose next batch is driven by the sweep before any inbox request reaches the process starts a new session, and the route moves to it.

**Destinations must be stable.** eve dedupes idempotency keys within one session. If a batch was accepted but the process stopped before recording it, and that session then ended, the retry starts a new session and the batch is delivered again. `destination` should give the same address for the same route so the new session is found by key; Slack's channel targets do.

**`outboxSendTool`** gives the agent one tool that enqueues through the outbox and dispatches at once. Its idempotency key is the session id and tool call id, so a retried tool call sends once. It refuses a destination not in its list. `tenant` is a string or `({ sessionId }) → string`. The model can mark a message urgent, which skips pacing and digests, only with `allowUrgent: true`. Approval and budgets still apply: a customer email comes back `waiting_approval`.

**Formatting.** The default `format` puts each untrusted event's head (type, subject, sender) and payload inside a fence with a random tag, and flattens line breaks in every head field, so a sender's name can't start a fake event. The route key is left out of a batch with an untrusted event, since a stranger can choose it (a PostHog event name, an email's `References`).

## 4. Extension points

| Interface | Built-ins | Write your own when… |
|---|---|---|
| `SourcePack` | linear, github, resend-inbound, posthog, standard-webhooks, timer | a source we don't ship |
| `RuntimeAdapter` | eve, callback | another agent runtime |
| `Dispatcher` | slack, resend, webhook | another delivery channel, or the app's own code for one of these |
| `Storage` | memory, Postgres | another database |

**Events:** for telemetry, `inbox.on(name, handler)` with `received`, `duplicate`, `dropped`, `kept`, `ignored`, `stale`, `pending`, `held`, `delivered`, `failed` or `dead`, and `outbox.on(name, handler)` with `queued`, `duplicate`, `refused`, `waiting_approval`, `approved`, `declined`, `held`, `merged`, `sent`, `failed` or `dead`. Both return a function that unsubscribes.
