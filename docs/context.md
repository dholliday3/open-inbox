# Context for whoever builds this

Facts about the systems open-inbox plugs into, and the decisions behind it, from the design conversation of 2026-12-16 and 2026-12-17. Check each fact against the source before relying on it; these were true on those dates.

## Decisions

1. **A standalone library, with an eve agent as its first consumer** (2026-12-17). It's not built inside that agent first.
2. **Not one inbox per user.** Route keys follow the conversation or the thing an event is about. Tenancy is an option (2026-12-17).
3. **The article's shape:** a firehose into an inbox, then the agent, then an outbox (Anthropic, "Building always-on agents", 2026-11-13).
4. **Don't rebuild what exists.** The runtime keeps durability, sessions, timers and human-in-the-loop. DBOS was the preferred engine. Inside an eve agent, the Postgres engine comes first because eve already runs durable workflows on Postgres; DBOS is the optional engine for runtimes without their own (design section 5).
5. **Same spirit as the siblings:**
   - drop in or plug in;
   - a small footprint (Postgres only);
   - scales by steps, not rewrites.

## Arguing against it (2026-12-17)

As a plug-in for eve, the inbox core is thin, because eve already does most of the article. open-inbox stands on its own for:
- the source packs;
- the ledger and triage;
- batching;
- the outbox, which eve's docs say eve doesn't have;
- runtimes other than eve.

Keep it thin and don't rebuild eve.

## eve (1.x; built with 1.0.0, tested on 1.0.0, 1.20.0 and the newest)

- **Custom channels:** `defineChannel` from `eve/channels`. Routes go under `/eve/v1/<name>/...`. `from(address).send(message, options)`: the same address reaches the same session. Docs: `node_modules/eve/docs/channels/custom.mdx`.
- **Send options:** `auth`, `context`, `outputSchema`, `title`, `callback`, `turnPolicy` (`"steer"` is the default, or `"queue"`), and `idempotencyKey`, which "makes a retried send reach the same session once".
- **Proactive sessions:** `to(slack, { channelId }).send(prompt, { auth: appAuth })` starts a session whose reply opens a Slack thread. Add `threadTs` to continue an existing thread.
- **`appAuth`:** the app's own identity (`principalType: "runtime"`), handed to schedule `run` functions.
- **Linear channel** (`eve/channels/linear`): Agent Sessions only, meaning delegations and mentions. It checks `Linear-Signature` with a 60-second skew. General issue events aren't covered, which is why `linear` is a source pack here.
- **The ambient-listening pattern:** a decision model filters what's clearly not for the agent; the agent can then call `no_reply`.
- **Outbox:** `patterns/durable-cross-channel-notifications.md` says eve has no built-in queue, and the outbox is the app's own.
- **Stranded sessions:** on eve's Postgres backend, a session can't resume after an eve version change. A send by session id returns 409 `session_stranded` (`ClientSessionStrandedError` in `eve/client`). That's from an earlier agent's spec; check it on 1.16.

## The sources

- **Linear webhooks:**
  - Headers: `Linear-Delivery` (a UUID per payload), `Linear-Event` (the entity type, e.g. `Issue` or `Comment`), and `Linear-Signature` (HMAC-SHA256 of the raw body, hex, no prefix).
  - The body has `webhookTimestamp`; reject it if more than 60 seconds off.
  - Actions are `create`, `update` and `remove` for Issue and Comment (seen in a third-party guide; check).
  - It retries 3 times, after 1 minute, 1 hour and 6 hours, when an answer takes over 5 seconds or isn't a 200 (docs, read 2026-12-24).
  - Linear's docs don't say whether a retry keeps `Linear-Delivery`, and retries can arrive late. Compare `data.updatedAt` with the subject's last seen value.
- **GitHub webhooks** (GitHub's docs, read 2026-12-24):
  - Headers: `X-GitHub-Event`, `X-GitHub-Delivery` (a redelivery keeps it), `X-Hub-Signature-256` (`sha256=` and the HMAC-SHA256 of the raw body, hex). The signature covers neither the headers nor a time.
  - Answer within 10 seconds. A failed delivery isn't retried by itself. Order isn't promised, and payloads are capped at 25 MB.
  - A `ping` arrives when the webhook is made. A pull request's timeline comments arrive as `issue_comment`.
  - eve's own `githubChannel` can also start turns on issues and CI from the App's webhook. The pack is for rules that change without a deploy, batching, and the ledger.
- **Resend inbound:**
  - The `email.received` webhook is signed with Svix (`svix-id`, `svix-timestamp`, `svix-signature`) and carries **metadata only**. Fetch the body and attachments from the received-emails API in `enrich`.
  - Dedupe on `data.email_id`.
  - Receiving needs a Resend address or a custom domain's MX record.
- **PostHog:**
  - The webhook destination (data pipelines) sends a templated JSON POST, with filters, custom headers and Hog code.
  - Whether it signs with Standard Webhooks comes only from a third-party guide; check it, or set a shared-secret header in the destination.
  - Dedupe on the event `uuid`.
  - Filter at PostHog so the firehose never reaches the agent.
- **Standard Webhooks:** `webhook-id`, `webhook-timestamp`, `webhook-signature`. <https://www.standardwebhooks.com>

## DBOS (for the optional engine)

- **DBOS Transact for TypeScript** is MIT-licensed, a library, and needs only Postgres. Its tables live in a `dbos` schema of a system database (`systemDatabaseUrl`).
- **Queues:** `DBOS.registerQueue(name, { globalConcurrency, workerConcurrency, rateLimit, partitionConcurrency, partitionWorkerConcurrency, partitionRateLimit, minPollingIntervalMs })`.
  - Enqueue options: `queuePartitionKey`, `deduplicationID` and `priority` (lower runs first).
  - Dequeue uses `FOR UPDATE SKIP LOCKED` and polls from 1 s with backoff.
- **Workflow ids are idempotency keys:** the default reuse policy is `"return-existing"`.
- **Other APIs:** `DBOS.send` / `recv`, `setEvent` / `getEvent`, durable `DBOS.sleep`, and `DBOS.createSchedule` / `applySchedules`. There's also a `Debouncer` that keeps only the last arguments, so batching still needs the ledger.
- **`DBOSClient.enqueue`** works from another process.
- **Kafka:** a receiver (`@dbos-inc/kafkajs-receive`) gives exactly-once processing. There's no Kinesis or SQS receiver; use a consumer plus `DBOSClient`.
- **Recovery across servers:** each process needs a fixed id (`DBOS__VMID`), and a restarted process recovers its own runs. A dead process's runs need the admin recovery endpoint, which is either DBOS Conductor or our own small job. Conductor needs **a paid licence in production**. DBOS's enterprise extensions are paid too, so use only the MIT library.
- **Scale they report:** about 100 → 1,000 → 8,000 workflows a second as they fixed lock contention, serialisation failures and an index, and 30,000 a second across thousands of servers.

## Prior art

An earlier internal eve agent had an always-on inbox (its spec's R9) and an outbox engine with pacing, digests and retries. Its requirements shaped this design; its code isn't used. R9's "Done when" is this repo's M2. Where docs/defaults.md cites "the earlier engine", that's its number, unmeasured.

## Siblings

- **[open-connect](https://github.com/dholliday3/open-connect):** credentials and scopes. Same tooling.
- **[open-memory](https://github.com/dholliday3/open-memory):** notes. Same library rules (no environment reads, options validated at construction, hooks may narrow but never widen).
