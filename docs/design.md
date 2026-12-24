# open-inbox design

How open-inbox works and why. [PLAN.md](../PLAN.md) says what gets built in what order. [configuration.md](configuration.md) lists every option, and [evaluation.md](evaluation.md) says how it's proven.

## 1. The position

An agent that works without being asked reacts to events: a new urgent Linear issue, an email from a customer, a spike in a PostHog metric. Calling the agent straight from each webhook breaks in three ways:
- two events at once start competing runs;
- a crash loses an event;
- every event costs a full model turn, even the ones nobody needed.

Anthropic's "Building always-on agents" describes the fix:
- every source writes to a durable inbox;
- one worker per inbox starts runs and batches what's waiting;
- an outbox holds what the agent sends.

open-inbox is that pattern as a library: you plug it into an agent runtime instead of rebuilding it per agent.

**What open-inbox does:**
- verifies and normalises events from each source;
- records every event in a ledger, exactly once;
- drops noise by rules, then by a cheap model check;
- routes each event to the right conversation;
- batches bursts into one turn;
- hands batches to the runtime;
- holds outgoing messages in an outbox with pacing, quiet hours, digests and approval.

**What it leaves to the runtime** (eve, by default):
- durable runs and sessions;
- timers and schedules;
- waiting on a person;
- tools and permissions.

eve already does these well (`docs/context.md`), so open-inbox never rebuilds them.

### Two lanes

Taken from an earlier internal agent's spec, R9 (decided 2026-11-22):
- **Interactive:** someone is waiting (a Slack mention, a DM, a thread reply). It goes straight to the runtime's own channel, which is already durable, ordered and streaming. open-inbox stays out of the way. It can record the message in the ledger, so there's one log of everything that reached the agent.
- **Ambient:** everything else (webhooks, email, product events) goes through open-inbox.

## 2. Concepts

- **Source:** where events come from, for example `linear`, `github`, `resend-inbound`, `posthog` or `webhook`. A **source pack** knows how to verify its signature, read its event id, normalise its payload, and suggest a route key.
- **Event:** one normalised record:
  - `id`, `tenant` (optional), `source` and `sourceEventId`;
  - `type`, for example `linear.issue.created` or `resend.email.received`;
  - `subject`: what it's about, for example `linear:issue:ENG-123`;
  - `actor`: who caused it, if known;
  - `trust`: `internal` (your own systems) or `untrusted` (outside senders, form posts, anything a stranger can write);
  - `occurredAt`, `receivedAt`;
  - `payload`, a reference to the raw body, and `status`.
- **Rule:** config that matches events and decides `drop`, `keep` (record only), or `deliver`, plus overrides such as the route key or urgency.
- **Triage:** an optional cheap model check after the rules. It answers "is this worth a turn?" and "how urgent?". Unsure means it goes through.
- **Route key:** what must be handled in order, as one conversation. Examples:
  - one Linear issue;
  - one email thread;
  - one customer's PostHog alerts;
  - one key for the whole agent.

  A route key is **not** a person by default.
- **Route:** the stored state of one route key:
  - where its conversation lives (a session id, or a Slack thread);
  - when it last delivered;
  - whether it's paused.
- **Batch:** all pending events for one route key, delivered as one turn.
- **Destination:** where a route's conversation lives in the runtime. For an eve agent on Slack, a Slack thread in an inbox channel.
- **Outbox message:** something the agent wants to send outside a reply: a notification, a digest entry, or a customer email waiting for a person's yes.
- **Tenant:** optional. Every row, rule and route key can carry one, so one deployment serves several companies or teams with nothing shared.

## 3. The flow

```
source ──► handler ──► ledger ──► rules ──► triage ──► route ──► batch ──► runtime turn ──► outbox ──► Slack / email / webhook
           verify,     insert      drop,     worth a    route     drain     (eve session)      pacing, quiet hours,
           ack fast    once        keep,     turn?      key       pending                      digests, approval
                                   deliver
```

1. **Handler.** A `Request → Response` route per source:
   - verify the signature over the raw body, and check the timestamp skew;
   - normalise the event;
   - insert it into the ledger with a unique `(tenant, source, sourceEventId)`. A duplicate insert is a no-op that still returns 200;
   - acknowledge at once, then wake the drain for its route key.

   Anything slow, such as fetching an email body, happens in the drain, never in the handler.
2. **Rules.** They run in the drain, in order: first match wins, and the default comes from config. Rules in code come first, then rules stored in Postgres, which change without a deploy. A `drop` or `keep` is recorded with the rule's name, so the log says why. If `enrich` then marks the event untrusted (an email that fails DMARC), the rules decide again on the lowered trust, so a rule for `trust: internal` never delivers a forged sender's mail. An event `enrich` could never check counts as untrusted; if the rules then wouldn't deliver it, it's dead-lettered with `enrich_failed`, and a replay checks it again.
3. **Triage.** Only for events still marked `deliver`, and only if a triage function is configured. It's one small model call, never a full turn. Its answer and reason go in the ledger.
4. **Route.** The route key comes from the rule, else from the source pack's default.
5. **Batch.** The drain takes the route key's lock, reads every pending event for it, and delivers them together. The batching window waits for a burst to settle, with a maximum wait so a steady stream still delivers.
6. **Deliver.** The runtime adapter sends the batch to the route's destination with an idempotency key equal to the batch id, so a retried delivery reaches the agent once. The route records the session.
7. **Settle.** The batch is marked delivered once the runtime accepts it. Failures retry with backoff, and dead-letter after a limit. An event that can't be classified, or whose outcome can't be saved, does the same.
8. **Outbox.** What the agent sends outside its reply goes into the outbox, which a dispatcher sends under the policies in section 7.

## 4. Order and concurrency

- **One drain per route key at a time,** held by a lease row in `route_locks` (tenant, route key, holder, lease end). A drain takes it with one insert that succeeds only if no live lease exists, renews it every third of the lease while it works, and deletes it when done; a drain that finds it taken returns at once, and a crashed holder's lease runs out (30 s by default). A drain that stalled past its lease finds its events taken when it creates the batch, and starts no turn. No connection is held during a delivery, and every statement stands alone, so the lock holds behind a transaction-mode pooler (Neon's `-pooler` URL, Supabase on port 6543, PgBouncer). Different keys drain in parallel. The tenant's spend lock is a transaction-scoped advisory lock around one short transaction, which poolers also keep on one server connection.
- **Hosts that freeze after the response.** On Vercel a function stops once the response and its `waitUntil` work finish, so a timer armed for the end of a settle window never fires. With `serverless: true`, `handle` hands its work to the request's `waitUntil` and waits out the settle window (and a busy route, and a retry backoff) inside it, up to `maxWaitMs + settleMs`; anything longer is the sweep's.
- **The ledger is the source of truth.** A wake signal only says "look". The drain always reads what is pending, so a lost wake costs latency, never an event.
- **A sweep is the safety net.** A periodic sweep drains any key with events due: pending past their window, or failed and due a retry. A route whose drain fails is reported in the sweep's result and doesn't stop the routes after it. On eve, this is an eve schedule.
- **Events arriving during a turn** for the same route are delivered with the runtime's queue policy by default (eve's `turnPolicy: "queue"`), so they become the next turn. A rule can mark an event urgent to steer the running turn instead.
- **Ordering inside a batch** is by `occurredAt`, then `receivedAt`. Sources that retry late (Linear can) are checked against the subject's last seen `updatedAt`, so a stale event can't overwrite a newer one. A created issue is never stale: it happens once, and a late one is still news. An event someone replays skips that check.

## 5. Runtimes and engines

**The runtime adapter** is how a batch reaches an agent.
- **eve (first):**
  - the handlers are an eve custom channel (`/eve/v1/inbox/<source>`);
  - delivery sends to the route's session by id, or starts one with `to(channel, target).send(...)` (for a Slack agent, a thread in the inbox channel) using the app's identity;
  - the sweep is an eve schedule.
- **A plain callback:** `(batch) => Promise<void>`, for any other runtime, such as the Claude Agent SDK or Managed Agents.

**The engine** is what drives the drain.
- **Postgres engine (default):**
  - lease-row locks, a wake after insert, and the sweep;
  - no extra infrastructure beyond the app's Postgres.

  It's enough for a few hundred events a day and well beyond.
- **DBOS engine (later, optional):** a DBOS partitioned queue per route key with `partitionConcurrency: 1`, a workflow per batch, and DBOS schedules for the sweep and the outbox. It's for runtimes without their own durability, or for volume the Postgres engine can't hold. It's built only when one of those is real (PLAN M9).

**Why not DBOS from the start:** an eve agent already runs eve's durable workflows on Postgres. A second durable engine beside it would double the moving parts for no gain at that volume.

## 6. Source packs

Each pack is a small module: verify, read the event id, normalise, suggest a route key, and optionally `enrich` in the drain.

| Pack | Verify | Event id | Route key default | Enrich (in the drain) | Trust |
|---|---|---|---|---|---|
| `linear` | HMAC-SHA256 of the raw body, hex, in `Linear-Signature`; reject `webhookTimestamp` more than 60 s off | webhook id, entity, action and id, plus `updatedAt` and a hash of `updatedFrom` for a change; `Linear-Delivery` when those are missing | `linear:issue:<issue id>` | none | internal for a person's change; untrusted for a bot's or one with no actor |
| `github` | HMAC-SHA256 of the raw body, hex, in `X-Hub-Signature-256`; GitHub signs no timestamp | `X-GitHub-Delivery` | the issue, pull request, discussion or branch, by the repository's id | none | internal when a person triggered it and everything in it was written by an owner, member or collaborator; untrusted otherwise |
| `resend-inbound` | Svix (`svix-id`, `svix-timestamp`, `svix-signature`) | `data.email_id` | the email thread: `References` / `In-Reply-To`, else the message id | fetch the body and attachment list from Resend's received-emails API (the webhook carries metadata only) | untrusted, unless the sender's domain is in an allow-list and DMARC passes; untrusted whenever enrich can't check it |
| `posthog` | a shared-secret header set in the destination's config, or Standard Webhooks signing if PostHog sends it | the event's `uuid` | from config, for example `posthog:<event>:<business id>` | none | untrusted unless configured |
| `standard-webhooks` | the Standard Webhooks spec (`webhook-id`, `webhook-timestamp`, `webhook-signature`) | `webhook-id` | from config | none | from config |
| `timer` | none: it's called in-process by the runtime's schedules | the schedule occurrence | from config | none | internal |

Adding a source means one pack: a verifier and a normaliser. No source gets its own path to the agent.

## 7. The outbox

eve sends a turn's reply itself. The outbox is for everything else:
- notifications to another channel;
- digests;
- proactive posts that should be paced;
- messages to customers.

- **Enqueue:** through a tool (`outbox__send`) or code, with destination, body, urgency and an idempotency key.
- **Policies, in order:**
  1. `beforeSend` (the app's checks: worth sending, data class);
  2. approval (destinations marked `requiresApproval`, such as customer email, wait for a person's yes, asked in Slack);
  3. quiet hours (per destination or recipient);
  4. pacing (at most N per recipient per period, with the rest held);
  5. digest (held items merge into one message once the hold ends).
- **Delivery:** a dispatcher per destination kind: Slack, email through Resend, a webhook, or the app's own code. It uses the provider's idempotency key where there is one. Delivery is at least once: a provider that accepts a request but loses the response may see a retry, which the idempotency key absorbs where the provider supports it.
- **Failures:** retry with backoff; dead-letter after a limit, visible in the ledger view. A crash counts as an attempt, whether it hit the send or the ask for approval, and either is picked up again once the claim's lease runs out. One recipient's failure never holds up another's messages.
- **Start quiet.** The article's advice: a new destination starts with a low daily budget, raised when people find the messages useful.

## 8. Tenancy

- **Off by default:** one implicit tenant.
- **When on:**
  - every event, route, rule set and outbox row carries a tenant;
  - lock keys include the tenant;
  - a source pack can read the tenant from the request (a path segment, a header, or the signing secret it matched);
  - rules and secrets can be set per tenant.
- One tenant's events never reach another's route. A test proves it.

## 9. Security

| Threat | Answer |
|---|---|
| A forged webhook | Every source verifies a signature over the raw body. An unsigned source is refused unless the config names it `allowUnsigned`, and that works only outside production |
| A replayed webhook | Timestamp skew limits per source, plus the unique `(tenant, source, sourceEventId)`. GitHub signs no timestamp and not its delivery id, so there only the second applies, and only to a replay that keeps the id |
| Prompt injection in an email or form post | The event is marked `untrusted`, and the runtime gets that label with the batch. The runtime should allow no automatic writes in that turn (its tool gate) |
| An event flood that burns money | Rules drop at the door; triage costs one small call; a spend guard caps turns per route and per source per hour, and holds the rest |
| Secrets in logs | Payloads are never logged; a redaction hook runs before storage. The ledger keeps payloads until the app clears them: there is no retention limit yet |
| One tenant reaching another | Tenant in every key and query, with a refusal test |
| Lost events | The ledger is written before the 200; the drain reads the ledger, not the wake |

## 10. Data model

All tables live in one schema (default `open_inbox`), in the app's Postgres or a separate one.

| Table | Columns |
|---|---|
| `events` | id, tenant, source, source_event_id (unique with tenant and source), type, subject, route_key, trust, urgency, status (`received`, `classifying`, `dropped`, `kept`, `ignored`, `stale`, `pending`, `delivering`, `delivered`, `failed`, `dead`), reason, rule, occurred_at, received_at, batch_id, duplicates, attempts, not_before, actor (jsonb), payload (jsonb), subject_version |
| `routes` | tenant, route_key, destination (jsonb), session_id, last_delivered_at, paused |
| `batches` | id, tenant, route_key, event_ids, sources, urgency, status (`delivering`, `delivered`, `failed`, `dead`), attempts, created_at, next_attempt_at, delivered_at, error, session_id |
| `subject_versions` | tenant, source, subject, version: the newest seen, for the stale check |
| `rules` | tenant, name, position, rule (jsonb), updated_at |
| `route_locks` | tenant, route_key, holder, lease_until |
| `outbox_locks` | tenant, destination, recipient, holder, lease_until |
| `schema_migrations` | version, name, applied_at |
| `outbox` | id, tenant, destination, recipient, kind (`message`, `digest`), subject, body, meta (jsonb), urgency, status (`queued`, `waiting_approval`, `held`, `sending`, `sent`, `failed`, `refused`, `declined`, `merged`, `dead`), reason, error, approval, decided_by, not_before, attempts, idempotency_key (unique with tenant), provider_message_id, sent_at, created_at, paced, digest_id, member_ids, duplicates, claim_token, lease_until |

## 11. Scaling

1. **Start:** the app's Postgres and the Postgres engine. An agent seeing a few hundred events a day is handled easily.
2. **A separate Postgres** for the inbox schema when its writes start to slow the app. The schema moves as is.
3. **More processes:** drains for different route keys run anywhere, and the route lease keeps each key to one drain.
4. **Filter at the source:** PostHog destination filters, Linear webhook resource types. The cheapest event is one never sent.
5. **A firehose in front:** Kafka or Kinesis takes the raw stream, and a consumer runs the rules and inserts only the survivors, using the shard and sequence number as `sourceEventId`.
6. **The DBOS engine** when a runtime lacks its own durability, or when the measured drain rate runs out (evaluation section 4).

## 12. Built on what works

| Learning | Source | What open-inbox does |
|---|---|---|
| A durable inbox, one worker per inbox, batching, a separate outbox; acknowledge fast; the inbox is the source of truth | Anthropic, "Building always-on agents" | The whole shape (sections 3–4, 7) |
| Start quiet and earn attention | Same article | Low default budgets per destination |
| Interactive and ambient lanes | An earlier agent's spec, R9 | Interactive traffic stays on the runtime's channels |
| A cheap decision model before a full turn; `no_reply` when nothing is worth saying | eve's ambient-listening pattern | Rules, then triage, then the agent may still stay quiet |
| Verify against the raw body, check timestamps, dedupe on the provider's id, expect retries and late events | Linear and Resend docs; Hookdeck's webhook guides | Source packs and the `updatedAt` check |
| The outbox is the app's own | eve's "Durable cross-channel notifications" pattern | open-inbox supplies it |
| Postgres `SKIP LOCKED` queues reach thousands of jobs a second; churn and vacuum are what hurt first | DBOS, Microsoft, and others' benchmarks | Postgres first; a separate database before a different technology |
| Firehoses belong in a log, not a queue | General practice | Kafka or Kinesis in front, with rules applied before Postgres |

## 13. Prior art

- **An earlier internal eve agent:** its spec's R9 (the always-on inbox) and R23 (ambient agents), and its outbox engine (pacing 15 minutes, digest after an hour, 5 attempts). Used as written requirements, not code: it supported two databases and two schedulers, which is what made it heavy.
- **eve 1.16:** custom channels, `from(address).send`, `turnPolicy`, idempotency keys, schedules, the Linear channel, ambient listening.
- **Siblings:** open-connect (credentials) and open-memory (notes) share the same library rules and tooling.
