# Defaults

Every default open-inbox ships with, where it comes from, and what the load test showed. A default is either **measured** here, or **unmeasured** with the source it was taken from. Change a default only with a measurement, and update this file in the same pull request.

## Load report

**On 4 vCPUs, one open-inbox process and its Postgres keep every event within 1 s of its batch being due up to about 800 webhooks a second. Past about 950 a second the process can't take more.** Nothing was lost or delivered twice at any rate.

### The machine

- Intel Xeon @ 2.10GHz, 4 vCPUs, 16 GiB, Linux 6.18 (a cloud container, December 17, 2026).
- Node 24.24.0, PostgreSQL 16.15 with its stock settings (`shared_buffers` 128 MB, `synchronous_commit` on).
- The sender, the inbox and Postgres all share those 4 vCPUs, so the ceiling is lower than on a split setup.

### How it was run

```sh
pnpm build
cd packages/bench
node dist/cli.js load --url postgres://postgres@localhost:5432/postgres \
  --rates 100,200,400,800,1200 --seconds 10 --routes 50
```

Each step gets a fresh schema, sends signed Linear comment webhooks open-loop at the target rate (a slow inbox doesn't slow the sender), waits for every delivery, and drops the schema. The agent is a callback that records each batch.

- **Lag** is how long after its batch was due each event reached the agent. A batch is due when it is full, or `settleMs` after its last event, or `maxWaitMs` after its first. Lag is the drain's own delay, without the batching wait.
- **Handle** is how long `inbox.handle` took to answer the webhook.
- **Row writes, dead tuples, WAL** are Postgres's counts for open-inbox's tables per 1,000 events (`pg_stat_user_tables`, `pg_current_wal_lsn`).

### Default batching, 50 routes

Three sweeps; the p95 columns give each run.

| Rate/s | Accepted/s | Handle p95 ms | Lag p95 ms | Events per batch |
|---|---|---|---|---|
| 100 | 100 | 2.1, 2.5, 2.3 | 11, 11, 14 | 20 |
| 200 | 200 | 1.8, 2.0, 1.9 | 71, 35, 39 | 40 |
| 400 | 400 | 10.6, 5.2, 4.6 | 327, 293, 257 | 30 to 50 |
| 800 | 794, 792, 793 | 87, 98, 101 | 756, 776, 781 | 50 |
| 1,200 | 933, 959 | 2,588, 2,368 | 11,816, 11,223 | 47 to 50 |
| 1,600 | 993 | 5,655 | 22,672 | 42 to 50 |

At 1,200 a second the process accepts about 950 and falls behind: answers take seconds and lag grows for as long as the load lasts.

### Other shapes

| Run | Result |
|---|---|
| 2,000 routes, so every batch holds one event (`--routes 2000`, 30 s) | p95 lag 6 ms at 200/s, 14 ms at 300/s, 2,305 ms at 400/s. **The ceiling is about 300 a second** when every event is its own batch. |
| `--max-events 10` at 800/s | p95 lag 397 ms. |
| `--max-events 200` at 800/s | p95 lag 656 ms. The batch size changes the size of each turn, not the ceiling. |
| The agent call takes 2 s (`--runtime-ms 2000`), 200 routes, 50/s, pool of 10 | Falls behind: 14 events a second delivered, p95 lag 45 s. |
| The same with a pool of 40 | 31 events a second, p95 lag 11 s. |

**Deliveries in flight are limited by the Postgres pool.** A drain holds a connection and its route's lock for the whole delivery call, so at most `pool max − 2` deliveries run at once (`maxLocks`). Batches per second ≈ `(pool max − 2) ÷ seconds per delivery call`. With eve, `send` returns once eve has queued the turn, so a delivery call is eve's queueing time, not the length of the turn. That time was not measured here.

### Table churn

About **6,100 row writes, 4,100 dead tuples and 5 MiB of WAL per 1,000 events** with 50 events per batch; up to 10,000 row writes and 6.5 MiB of WAL when every event is its own batch. Each test event carried a 780-byte comment. Autovacuum keeps up at these rates with stock settings; a busier ledger should tune it for the events table.

### What this means for scaling

Design section 11's steps start with a separate Postgres. The design expects Dwight to see a few hundred events a day; one process on a small machine handles hundreds a second. So the trigger for that step is a measured slowdown in the app, not a guess. An export of Dwight's ledger will show its real rate.

## Every default

| Option | Default | Source | Status |
|---|---|---|---|
| `batch.settleMs` | 2,000 ms | Connie's `INBOX_BATCH_MS` | unmeasured as a choice; the load test shows the drain stays well inside it up to 800/s |
| `batch.maxWaitMs` | 30,000 ms | none | unmeasured |
| `batch.maxEvents` | 50 | none | unmeasured as a choice; the load test shows 10, 50 and 200 give the same ceiling, so it sets turn size only |
| `retry.attempts` | 5 | Connie's outbox engine | unmeasured |
| `retry.baseMs`, `retry.maxMs` | 1 s doubling, capped at 5 min | none | unmeasured |
| `classifyLeaseMs` | 30,000 ms | none | unmeasured |
| `classifyBatch` | 10 | none | unmeasured |
| `triageTimeoutMs` | 10,000 ms | none | unmeasured; the triage eval reports cost, not latency |
| `enrichTimeoutMs` | 10,000 ms | none | unmeasured |
| `deliveryTimeoutMs` | 60,000 ms | eve's `send` returns once the turn is queued | unmeasured |
| `maxBodyBytes` | 1 MiB | Linear, Resend and PostHog webhook bodies are a few KB | unmeasured against real webhooks |
| `maxSkewMs` (Linear) | 60 s | Linear's documented webhook timestamp window | from the provider |
| `maxSkewMs` (Resend, PostHog, Standard Webhooks) | 5 min | the Svix libraries' tolerance; the Standard Webhooks spec names none | from the provider's library |
| `resend-inbound.maxEmailBytes` | 1 MiB | none | unmeasured |
| Postgres `maxLocks` | pool max − 2, at least 1 | the load test: it caps deliveries in flight | measured relationship; size the pool for your delivery time |
| Postgres outbox lease | 30 s | none | unmeasured |
| Outbox `pacing` | 1 message per 15 min per recipient | Connie's `pacingMs` | unmeasured |
| Outbox `digestAfterMs` | 1 hour | Connie's `digestAfterMs` | unmeasured |
| Outbox `startQuiet` | 5 a day for the first 14 days | design section 7 says start quiet, with no number | unmeasured |
| Outbox `requiresApproval` | `["email"]` | AGENTS.md: customer email waits for a person's yes | a rule, not a number |
| Outbox `leaseMs` | 60 s | longer than a provider call with its timeout | unmeasured |
| Outbox `sendTimeoutMs` | 30 s | half the lease | unmeasured |
| Outbox `dispatchLimit` | 100 | none | unmeasured |

## Triage eval

**Not run yet: there is no labelled set.** It needs real Dwight events in a ledger, labelled by Daniel or Tim. Running it with a live model spends money, so it waits for Daniel's yes.

1. Export the events that reached triage, as the ledger stored them (after the `redact` hook):
   `node dist/cli.js export --url <dwight's database> --tenant <tenant> --since 2026-12-01 > cases.jsonl`
   One in five events is held out as `test`, by a hash of its id, so the split stays the same on every export. Keep the file out of git: it holds real messages.
2. Fill `label.worth` (true or false) on each line, and `label.urgency` (`normal` or `high`) where it matters.
3. Run triage over the dev split:
   `node dist/cli.js triage --cases cases.jsonl --triage ./my-triage.js --split dev`
   The module's default export is the `Triage` function; an optional `spent()` export returns the running total spent, for cost per event.
4. It reports precision, recall, urgency agreement, cost per event, errors (counted as deliver, as the inbox does) and the ids of missed events. Tune on `dev` only, and report `test` once.
