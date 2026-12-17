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
| `storage` | **required** | `postgres(pool, { schema })` (create the tables with `migrate(pool, { schema })`; each running drain holds one pool connection, and `maxLocks`, default the pool size less 2, caps how many, so webhooks always get a connection), `memoryStorage()`, or your own `Storage` |
| `sources` | **required** | Source packs, each with its own secrets and options |
| `runtime` | **required** | `eveRuntime(...)` or `callbackRuntime(fn)` |
| `rules` | `[]` | Ordered rules; first match wins |
| `defaultAction` | `"keep"` | What happens to an event no rule matches: `"deliver"`, `"keep"` or `"drop"`. "Keep" records it without a turn, which is the start-quiet default |
| `triage` | none | `(event, ctx) → { action: "deliver" \| "ignore", urgency?, reason }`. Unsure must return `deliver` |
| `routeKey` | the source pack's default | `(event) → string`. A rule can override it per event |
| `batch.settleMs` | measured; until then 2,000 ms (Connie's `INBOX_BATCH_MS`) | Wait this long after the last event on a route before delivering |
| `batch.maxWaitMs` | measured | Deliver even if events keep arriving |
| `batch.maxEvents` | measured | Split a batch bigger than this |
| `retry` | 5 attempts with backoff (Connie's outbox engine) | For delivery and dispatch |
| `spend.turnsPerRoutePerHour`, `spend.turnsPerSourcePerHour` | measured | Hold and later batch events beyond these |
| `tenancy` | off | `{ from: (req) => tenantId }` to turn it on |
| `retention.payloadDays` | open question in PLAN | How long payloads are kept; metadata is kept longer |
| `production` | **required** | Refuses `allowUnsigned` when true |
| `redact` | none | `(event) → event` before storage |
| `clock`, `ids`, `logger` | system clock, random ids, silent | For tests and logging |

### Source packs

Each pack comes from `@open-inbox/sources` or its subpath (`/linear`, `/resend-inbound`, `/posthog`, `/standard-webhooks`, `/timer`). A `secret` is required unless `allowUnsigned: true`, which production refuses.

| Pack | Options and defaults |
|---|---|
| `linear` | `secret`; `maxSkewMs` 60,000 (Linear's documented window). Events route by the issue's id, so a renamed or moved issue stays on one route. Only a person's change is `internal`; a bot's or a change with no actor is `untrusted`. The dedupe key is the webhook id, entity, action, id and `updatedAt`, so a retry under a new `Linear-Delivery` is kept once; whether Linear refreshes `updatedAt` on a retry isn't documented and is unverified against Linear |
| `resendInbound` | `secret` (`whsec_...`); `apiKey` **required** (read received emails, sent only in `Authorization`); `trustedDomains` `[]` (exact sender domains; trusted mail turns untrusted in `enrich` unless DMARC passes and the From header's domain matches); `fetch` global; `maxEmailBytes` 1 MiB (unmeasured: a guess at a large text email; bigger mail is stored untrusted with `emailTooLarge` and no body); `maxSkewMs` 300,000 (Svix libraries' tolerance). The text body is kept and the html dropped when both exist. A reply joins its thread's route by `References`, which an outside sender can write, so treat a thread's route as a grouping, not as proof the mail belongs there; the mail itself stays untrusted |
| `posthog` | `secret`; `signing` `"header"` (the secret in a header you add to the destination) or `"standard-webhooks"` (`secret` is a `whsec_...`); `header` `x-posthog-secret` (our name: PostHog documents no signing of its own); `routeKey` `posthog:<event>`; `trust` `"untrusted"` (raise to `"internal"` only for a destination that sends your own alerts, since a project's events can come from anyone's browser); `maxSkewMs` 300,000 |
| `standardWebhooks` | `name` **required**; `secret` (`whsec_...`); `toEvent` (may lower trust, never raise it); `trust` `"untrusted"`; `routeKey`; `maxSkewMs` 300,000 |
| `timer` | `name` `timer`; `routeKey`. Refuses HTTP; build events with `pack.occurrence(schedule, at)` and `inbox.ingest`. Pass the scheduled slot time as `at`, not the time the job ran, so a retried run dedupes onto the same event |

### Outbox

| Option | Default | What it does |
|---|---|---|
| `outbox.destinations` | none | Named dispatchers, e.g. `slack: slackDispatcher({ token })` and `email: resendDispatcher({ apiKey, from })` |
| `outbox.requiresApproval` | `["email"]` | Destination kinds that wait for a person's yes |
| `outbox.approve` | none; **required** if `requiresApproval` is non-empty | `(message) → Promise<"yes" \| "no">`. For eve, ask through the runtime's human-in-the-loop |
| `outbox.quietHours` | none | Per destination or recipient: a time zone and hours |
| `outbox.pacing` | 1 per 15 minutes per recipient (Connie's `pacingMs`), until measured | How often one recipient may be messaged |
| `outbox.digestAfterMs` | 1 hour (Connie's), until measured | Held messages merge into one digest after this |
| `outbox.startQuiet` | a low daily budget per new destination, measured | The article's "start quiet and earn attention" |
| `outbox.beforeSend` | none | `(message) → message or Refusal`: the app's own checks |

### eve adapter

| Option | Default | What it does |
|---|---|---|
| `destination` | **required** | `(route) → { channel, target }` for a new conversation, e.g. a Slack thread in an inbox channel |
| `auth` | the schedule's `appAuth` | Who the turn runs as |
| `turnPolicy` | `"queue"`; `"steer"` for urgent events | How a batch treats a running turn |
| `format` | built-in | `(batch) → message`: how events read to the model, with trust labels and links |
| `sweepCron` | every minute | The sweep schedule |
| `channelPath` | `/eve/v1/inbox` | Where the source routes are mounted |

## 4. Extension points

| Interface | Built-ins | Write your own when… |
|---|---|---|
| `SourcePack` | linear, resend-inbound, posthog, standard-webhooks, timer | a source we don't ship |
| `RuntimeAdapter` | eve, callback | another agent runtime |
| `Dispatcher` | slack, resend, webhook | another delivery channel |
| `Storage` | memory, Postgres | another database |
| `Engine` | Postgres; DBOS later | another queue or workflow engine |

**Events:** `inbox.on("received" | "dropped" | "delivered" | "failed" | "sent" | "held", handler)` for telemetry. OpenTelemetry spans are emitted when a tracer is passed.
