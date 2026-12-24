# open-inbox plan

What gets built, in what order, and how each step is proven. It's written so that a session that wasn't part of the design conversation can build it end to end. Read these alongside it:
- [docs/design.md](docs/design.md): how it works and why.
- [docs/configuration.md](docs/configuration.md): every option, hook and extension point.
- [docs/evaluation.md](docs/evaluation.md): tests, scenarios, load and triage evaluation, real-surface checks.
- [docs/context.md](docs/context.md): facts about eve, the sources and DBOS, and the decisions behind this design.

Started 2026-12-17, a sibling of open-connect and open-memory.

## 1. Goal

A TypeScript library that gives an agent an always-on inbox and outbox. Events from any source are:
- verified, recorded exactly once, and filtered;
- routed to the right conversation and batched;
- delivered to the agent runtime;
- answered through an outbox that paces, holds quiet hours, digests, and waits for approval where needed.

It plugs into eve first and works with any runtime through a callback. It needs only Postgres.

**First consumer:** an eve agent, handling three sources:
- Linear issue events;
- PostHog events and alerts;
- inbound email through Resend.

## 2. Scope

**In:**
- Source packs: `linear`, `github`, `resend-inbound`, `posthog`, `standard-webhooks` and `timer`.
- The ledger, rules, triage hook, routing, batching, retries, the dead letter, and the spend guard.
- The Postgres engine: lease-row route locks, wake, and sweep.
- The eve adapter (a custom channel, delivery to sessions, the sweep as an eve schedule), plus a callback adapter.
- The outbox: tool, policies, and dispatchers for Slack, Resend email and webhooks.
- Optional tenancy.
- A CLI: `open-inbox migrate | replay | inspect`.
- Evaluation: the scenario library, end-to-end runs through eve, load tests, and a triage-quality eval.

**Later, only on a real trigger:**
- the DBOS engine;
- Kafka or Kinesis intake.

**Out:**
- Timers and schedules: the runtime has them.
- Interactive chat: the runtime's own channels.
- A dashboard beyond JSON endpoints and the CLI.
- A hosted service.

## 3. Repository layout

```
packages/core        event schema, ledger operations, rules, routing, batching,
                     the Storage/RuntimeAdapter/SourcePack interfaces, in-memory storage
packages/postgres    Postgres storage: migrations, lease-row locks, the claim queue
packages/sources     linear, github, resend-inbound, posthog, standard-webhooks, timer
packages/eve         eve custom channel, delivery to sessions, sweep schedule, outbox tool
packages/outbox      the outbox: policies, OutboxStorage, dispatchers for slack, resend, webhook
packages/cli         open-inbox migrate | replay | inspect
packages/open-inbox  the published package: re-exports, subpaths and the open-inbox bin
packages/dbos        later: the DBOS engine (M9)
packages/bench       private: load tests and the triage eval
testing/             fake providers (Linear, GitHub, Resend, PostHog), a fake runtime, a scripted clock
testing/conformance  the storage conformance suite and shared test helpers
testing/scenarios    the scenario library (YAML)
examples/eve-agent   a minimal eve agent using open-inbox, used by the end-to-end tests
examples/eve-tickets starts an agent from new Linear tickets, and sends Slack through the app's own code
```

Two packages are published. `@dholliday3/open-inbox` re-exports `core`, with subpaths `@dholliday3/open-inbox/pg`, `/sources`, `/outbox` and, with M9, `/dbos`, and the `open-inbox` bin. `@dholliday3/open-inbox-eve` is the eve extension. Every other package is private: the build copies the ones `@dholliday3/open-inbox` uses into its `dist/_internal` (`scripts/bundle-internal.mjs`), and `scripts/check-pack.mjs` fails CI if a published package would need a private one. The example eve agent imports only from `@dholliday3/open-inbox`, so CI's eve evals run through the package.

**Tooling:** match open-connect exactly:
- pnpm 10.28.0, Biome 2.6.11, TypeScript 7.0.2, Vitest 5.1.2;
- `pnpm check`;
- GitHub Actions CI;
- Node `>=24`, as eve asks.

Pin eve exactly in development, at the oldest release the packages support (1.0.0): the published extension records the eve that built it, and an agent on an older eve refuses it. CI also runs on 1.20.0 and the newest release.

## 4. Public API

```ts
import { openInbox } from "@dholliday3/open-inbox";
import { postgres } from "@dholliday3/open-inbox/pg";
import { linear, resendInbound, posthog } from "@dholliday3/open-inbox/sources";
import { eveRuntime } from "@dholliday3/open-inbox-eve/runtime";

export const inbox = openInbox({
  storage: postgres(pool, { schema: "open_inbox" }),
  sources: [
    linear({ secret: env.LINEAR_WEBHOOK_SECRET }),
    resendInbound({ secret: env.RESEND_WEBHOOK_SECRET, apiKey: env.RESEND_API_KEY, trustedDomains: ["example.com"] }),
    posthog({ secret: env.POSTHOG_WEBHOOK_SECRET, routeKey: (e) => `posthog:${e.event}:${e.properties.business_id}` }),
  ],
  rules: [
    { name: "ignore-bot-edits", match: { source: "linear", actor: { isBot: true } }, then: "drop" },
    { name: "urgent-bugs", match: { type: "linear.issue.created", "payload.data.priority": 1 }, then: "deliver", urgency: "high" },
  ],
  defaultAction: "keep",
  triage: undefined,                        // or (event) => decide(...) for a cheap model check
  batch: { settleMs: undefined, maxWaitMs: undefined },   // measured defaults (configuration.md)
  spend: { turnsPerRoutePerHour: undefined, turnsPerSourcePerHour: undefined },
  runtime: eve,
});
// const eve = eveRuntime({ destination: (route) => ({ channel: slack, target: { channelId: config.inboxChannel } }) });

// eve: agent/channels/inbox.ts
export default eve.channel(inbox);
// eve: agent/schedules/inbox-sweep.ts
export default eve.sweep(inbox, { outbox });
// eve: agent/tools/outbox__send.ts
export default outboxSendTool(outbox, { destinations: ["slack"] });

await inbox.ingest(event);                  // for code-originated events (timers, a Kafka consumer)
await inbox.replay({ eventIds });           // re-run rules and delivery for chosen events
await inbox.inspect({ routeKey });          // what arrived, what was dropped and why, what was delivered
// open-inbox/outbox: openOutbox({ storage, destinations, approve, ... }) (configuration.md, Outbox)
await outbox.send({ destination, recipient, body, urgency, idempotencyKey });
```

**Types that matter:**
- `InboxEvent`: design section 2.
- `SourcePack`: `{ name, verify(req, rawBody), parse(rawBody, headers) → InboxEvent[], routeKey?(event), enrich?(event, ctx) }`.
- `RuntimeAdapter`: `{ deliver({ batch, events, route, signal }) → { sessionId?, destination? } }`. Throwing retries the same batch; `PermanentDeliveryError` dead-letters it; `DeliveryNotReadyError` waits without using an attempt.
- `Refusal`: a typed error with `code`, which is one of `bad_signature`, `stale_timestamp`, `unknown_source`, `unsigned_in_production`, `tenant_mismatch`, `too_large`, `bad_request` or `not_allowed`, and a plain `message` that says what to do.

## 5. Milestones

Each milestone lands as one pull request with its tests. "Done when" items are named tests unless marked as a manual check. Refusal tests come before any second happy path.

### M0. Skeleton, event schema, options (about 1 day)
- Workspace, CI, the `InboxEvent` schema, and `Refusal`.
- `openInbox(options)` validates every option at construction and reads no environment variables.

*Done when:*
- Invalid options give one error naming every bad field.
- Two instances share nothing.

### M1. Ledger and rules in memory (about 3 days)
- In-memory storage, `ingest`, dedupe on `(tenant, source, sourceEventId)`, and statuses.
- Rules (first match wins, the default action, the reason recorded), route keys, and `inspect`.

*Done when:*
- A duplicate event is recorded once and reported as a duplicate.
- A dropped event records its rule name.
- An event in tenant A never appears in tenant B's `inspect`.

### M1e. Scenario harness and refusal table (about 2 days)
- The scenario format (evaluation section 3), a runner with a scripted clock, and a fake runtime that records deliveries.
- The refusal table: one row per refusal code and per abuse path (forged, replayed, unsigned in production, cross-tenant, over budget).

*Done when:* the runner fails a scenario whose `expect` isn't met and names the event and expectation that broke. From here on, scenarios run in CI, and through `eve eval` (the M5 suite).

### M2. Postgres storage and engine (about 3 days)
- Migrations for the `open_inbox` schema.
- A lease-row lock per route key, the wake after insert, and the sweep.
- Batching (`settleMs`, `maxWaitMs`), retries with backoff, and the dead letter.
- The storage conformance suite, run on memory and Postgres.

*Done when* (R9's tests from an earlier agent, carried over):
- A duplicate webhook produces one delivery.
- A burst of five events on one route produces one batch.
- A drain killed mid-delivery loses no event and delivers it once on retry.
- Two drains never hold the same route key.
- A lost wake is picked up by the next sweep.

### M3. Source packs (about 4 days)
- `linear`, `resend-inbound` (with the body fetched in `enrich`), `posthog`, `standard-webhooks` and `timer`.
- Fake providers that sign like the real ones.

*Done when:*
- Each pack accepts a correctly signed request.
- Each pack refuses a bad signature, and one with a stale timestamp where the source has one.
- Each pack parses the provider's documented sample payload.
- A late Linear retry older than the subject's last `updatedAt` is marked stale, not delivered.

### M4. Triage and spend guard (about 2 days)
- The `triage` hook (with a deterministic fake in tests), and urgency.
- The spend guard: turns per route and per source per hour, with the rest held and later batched.

*Done when:*
- Triage `ignore` records its reason and delivers nothing.
- An event triage can't decide on is delivered.
- Exceeding a budget holds events and delivers them as one batch when the window opens.

### M5. eve adapter (about 4 days)
- `eve.channel(inbox)`: routes `/eve/v1/inbox/<source>` and the raw body for verification.
- Delivery:
  - send to the route's session by id;
  - start one with `to(channel, target).send` using `appAuth` when none exists;
  - idempotency key = `open-inbox:<tenant>:<batch id>`;
  - `turnPolicy: "queue"`, or steer when urgent.
- Stranded sessions after an eve version change: a 409 `session_stranded` replaces the session and doesn't retry (from an earlier agent's spec, R9). An ended session is replaced the same way.
- `eve.sweep(inbox, { outbox })` as an eve schedule.
- The `outbox__send` tool (`outboxSendTool`).
- `examples/eve-agent`, and the end-to-end suite through `eve eval` with a scripted model.

Read eve's installed docs first: `node_modules/eve/docs/channels/custom.mdx`, `.../concepts`, `.../schedules.mdx` and `.../patterns/durable-cross-channel-notifications.md`.

*Done when:*
- The scenario library passes through `eve eval`. (Done in M1e: scenarios marked `eve: true` run through a real eve dev server.)
- A second event on a route continues the same session.
- A stranded session is replaced once.

### M6. A real eve agent (about 3 days; a pull request in that agent's repo)
- In the agent: an inbox channel, a sweep schedule and an inbox config (sources, rules and the inbox channel), plus the migration in its database setup. `docs/eve.md` has the steps.
- Set up a Linear workspace webhook (Issue and Comment), Resend receiving with an `email.received` webhook, and a PostHog webhook destination with filters.

*Done when* (a manual check in a test channel only, recorded in the PR):
- A new Linear issue matching a rule opens a thread in the test channel, and a comment on it continues the same thread.
- An email to the agent's address opens a thread marked untrusted.
- A PostHog test event reaches its route, and five quick ones arrive as one batch.
- A forged request is refused.

### M7. Outbox (about 4 days)
- Policies: `beforeSend`, approval, quiet hours, pacing, digests and start-quiet budgets.
- Dispatchers for Slack, Resend email (with Resend's idempotency key, if it has one; check) and webhooks.
- Retries and the dead letter.

*Done when:*
- A message to an approval destination waits for a yes and is sent once after it.
- A message in quiet hours waits until they end.
- Over-pace messages merge into one digest.
- A dispatcher crash after the provider accepted sends no duplicate where the provider honours an idempotency key.
- Manual check in a real agent: a customer email draft asks for a yes in the test channel and sends only after it.

### M8. Evaluation (about 3 days)
- `packages/bench`:
  - load tests (ingest rate, drain latency p50 and p95, table churn) against a local Postgres;
  - the triage eval on a labelled set of real events from a ledger.
- Record the defaults chosen in `docs/defaults.md`.

*Done when:*
- The load report states the ingest and drain rates where p95 latency stays under the settle window, on a named machine.
- The triage eval reports precision and recall of "worth a turn" against human labels, with cost per event.
- Every default is measured, or marked "unmeasured" with its source.

*Status:* the load report and every default are in `docs/defaults.md`. The triage eval's tools (`open-inbox-bench export` and `triage`) are built and tested; the eval itself waits for a labelled export of a real ledger, after M6.

### M9. Optional: DBOS engine and firehose intake (about 1 week; only on a trigger)
**Trigger, either of:**
- a consumer without its own durable runtime;
- a measured drain rate the Postgres engine can't hold (M8).

**Builds:**
- `packages/dbos`: a partitioned queue per route key with `partitionConcurrency: 1`, a workflow per batch, and DBOS schedules for the sweep and the outbox;
- a Kafka consumer through DBOS's receiver, or a Kinesis consumer using `DBOSClient.enqueue`.

*Done when:*
- The M2 and M7 tests pass on the DBOS engine.
- The load report shows its rates beside the Postgres engine's.

**Total:** roughly 5 weeks to M8, plus M9 if triggered. These are guesses, to be replaced with measured times.

## 6. Risks

| Risk | What we do |
|---|---|
| A source changes its signing or payload | Packs are small and tested against the provider's own samples; fake providers sign the same way |
| Linear's retries arrive late or out of order | The `updatedAt` check per subject; dedupe on `Linear-Delivery` |
| Noise burns model spend | Rules first, triage second, the spend guard, and filtering at the source |
| Prompt injection through email | Untrusted label, the runtime's write gate, and approval for anything sent outside |
| eve's channel or session API changes | Pin eve; the adapter is one package with an end-to-end suite |
| Stranded eve sessions after an upgrade | Replace on `session_stranded` (M5) |
| Building DBOS support nobody needs | M9 only on a trigger |

## 7. Open questions

1. **The inbox channel:** one inbox channel, or a thread per route in the channel the source belongs to. A test channel is used until that's decided.
2. **Resend inbound:** a custom domain or a Resend address for the agent. A custom domain needs an MX record.
3. **PostHog signing:** the `posthog` pack supports both a shared-secret header and Standard Webhooks. PostHog's own docs (read 2026-12-17) don't mention signing; only Hookdeck's guide says a destination's signing secret adds `webhook-*` headers. Confirm on a real destination in M6.
4. **Ledger retention:** how long to keep payloads (a privacy choice); event metadata is kept longer. Until that's decided nothing is deleted, and configuration.md says so.
5. **Publishing:** the code is MIT-licensed; publishing to npm is the owner's call.
