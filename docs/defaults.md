# Defaults

Every default open-inbox ships with, where it comes from, and what the load test showed. A default is either **measured** here, or **unmeasured** with the source it was taken from. Change a default only with a measurement, and update this file in the same pull request.

## Load report

**On 4 vCPUs, one open-inbox process and its Postgres deliver every event within 1 s of its batch being due at 800 webhooks a second, in three runs out of three. At 1,000 a second they fall behind.** Nothing was lost, delivered twice or delivered early at any rate.

### The machine

- Intel Xeon @ 2.10GHz, 4 vCPUs, 16 GiB, Linux 6.18 (a cloud container, December 17, 2026).
- Node 24.24.0, PostgreSQL 16.15 with its stock settings (`shared_buffers` 128 MB, `synchronous_commit` on, autovacuum on).
- The sender, the inbox and Postgres all share those 4 vCPUs, so the ceiling is lower than on a split setup.

### How it was run

```sh
pnpm build
cd packages/bench
node dist/cli.js load --url postgres://postgres@localhost:5432/postgres \
  --rates 100,200,400,800,1000,1200 --seconds 10 --routes 50
```

Each step gets a fresh schema, sends signed Linear comment webhooks open-loop at the target rate (a slow inbox doesn't slow the sender), waits for every delivery, and drops the schema. The agent is a callback that records each batch as it arrives. The sweep stops at the first rate that fails.

- **Lag** is how long after its batch was due each event reached the agent. A batch is due when it is full, or `settleMs` after its last event's `receivedAt`, or `maxWaitMs` after its first. Lag is the drain's own delay, without the batching wait. A batch more than 10 ms before its due time counts as **early**, a batching bug.
- **Handle** is how long `inbox.handle` took to answer the webhook.
- **Delivered/s** is events delivered per second from the first webhook to the last delivery, batching waits included.
- **Row writes, dead tuples, WAL** are Postgres's counts for open-inbox's tables per 1,000 events (`pg_stat_user_tables`, `pg_current_wal_lsn`).
- A rate passes when every webhook was accepted, ingest stayed within 5% of the target, nothing was lost, doubled or early, and p95 lag stayed under `settleMs`.

### Default batching, 50 routes

Three sweeps. Each cell lists the three runs.

| Rate/s | Accepted/s | Delivered/s | Handle p95 ms | Lag p95 ms | Lag max ms | Passed |
|---|---|---|---|---|---|---|
| 100 | 100 | 83 | 2.4, 2.3, 2.5 | 10, 12, 10 | 13, 15, 15 | 3 of 3 |
| 200 | 200 | 166 | 2.0, 1.9, 1.7 | 29, 42, 27 | 33, 45, 35 | 3 of 3 |
| 400 | 400 | 332 | 5.6, 3.6, 5.7 | 324, 226, 299 | 367, 254, 316 | 3 of 3 |
| 800 | 799, 795, 793 | 664 | 58, 70, 97 | 578, 591, 739 | 731, 684, 883 | 3 of 3 |
| 1,000 | 901, 961, 914 | 776 to 906 | 1,014, 381, 859 | 5,193, 2,309, 4,771 | 5,305, 2,928, 4,920 | 0 of 3 |

Events per batch were 20 at 100/s, 40 at 200/s and 50 (full) from 400/s. At 1,000 a second the process accepts 900 to 960 and lag grows for as long as the load lasts. An earlier sweep at 1,200 and 1,600 a second accepted at most 993 a second.

### Other shapes

| Run | Result |
|---|---|
| 2,000 routes, so every batch holds one event (30 s) | p95 lag 7 ms at 200/s, 15 ms at 300/s, 2,649 ms at 400/s. **About 300 a second** when every event is its own batch. |
| `--max-events 10` | Passed 800/s (p95 lag 288 ms) and 1,000/s (1,049 ms); failed 1,200/s (accepted 976/s). |
| `--max-events 200` | Passed 800/s (p95 lag 787 ms); failed 1,000/s (2,010 ms). |
| The agent call takes 2 s (`--runtime-ms 2000`), 200 routes, 50/s, pool of 10 | With advisory locks (before 2026-12-19): falls behind, 15 events a second delivered, p95 lag 43 s. With lease rows: keeps up, 46.9 a second delivered, p95 lag 9 ms. |
| The same with a pool of 40, advisory locks | 33 events a second, p95 lag 8.9 s. |
| Lease-row route locks (2026-12-19, same 4 vCPU container, 10 s steps) | Passed 600/s (p95 lag 652 ms). 800/s passed 1 of 2 runs (p95 1,583 ms; the other 2,710 ms). Advisory locks passed 800/s 3 of 3, so lease rows cost some headroom at the top. |

**Batch size moves the ceiling a little:** batches of 10 kept up at 1,000/s, batches of 200 didn't. Its real cost is the size of each turn, so it stays a choice about the agent, not about throughput.

**Deliveries in flight no longer hold a connection.** With advisory locks a drain held a connection for the whole delivery call, so the pool capped deliveries in flight (`maxLocks`). Route locks are now lease rows, so a slow agent call holds a row, not a connection, and a pool of 10 kept up with 2-second calls. Small pools are fine, which is what serverless hosts need.

### Table churn

About **6,100 row writes and 5 MiB of WAL per 1,000 events** with 50 events per batch; 10,000 row writes and 6.6 MiB of WAL when every event is its own batch. Each test event carried a 780-byte comment.

In steps where autovacuum didn't run, about 4,100 dead tuples per 1,000 events were left. Autovacuum ran on these tables during 8 of the 25 steps, which brought dead tuples down in those steps, so stock autovacuum settings were enough for 10- to 30-second bursts. Nothing here measured hours of sustained load.

### What this means for scaling

Design section 11's steps start with a separate Postgres. The design expects the first consumer to see a few hundred events a day; one process on a small machine handles hundreds a second. So the trigger for that step is a measured slowdown in the app, not a guess. An export of a real ledger will show its real rate.

## Every default

| Option | Default | Source | Status |
|---|---|---|---|
| `batch.settleMs` | 2,000 ms | the earlier engine's `INBOX_BATCH_MS` | unmeasured as a choice; the load test shows the drain stays well inside it up to 800/s |
| `batch.maxWaitMs` | 30,000 ms | none | unmeasured |
| `batch.maxEvents` | 50 | none | unmeasured as a choice; the load test shows 10, 50 and 200 give the same ceiling, so it sets turn size only |
| `retry.attempts` | 5 | the earlier engine's outbox engine | unmeasured |
| `retry.baseMs`, `retry.maxMs` | 1 s doubling, capped at 5 min | none | unmeasured |
| `defaultAction` | `"keep"` | design: quiet by default, an unmatched event is kept, not delivered | a rule, not a number |
| `leases.classifyMs` | 30,000 ms | none | unmeasured |
| `autoDrain` | `true` | none | a choice, not a number |
| `spend.turnsPerRoutePerHour`, `spend.turnsPerSourcePerHour` | none (off) | none | off until set |
| The spend window (not an option) | 1 hour | the budgets are per hour | fixed |
| Classify batch size (not an option) | 10 events per pass | none | unmeasured |
| Longest route key stored as is (not an option) | 1,024 bytes, then its first 200 characters and a hash | Postgres refuses an index row of about 2.7 KB, and the key shares its rows with a tenant | unmeasured |
| `triageTimeoutMs` | 10,000 ms | none | unmeasured; the triage eval reports cost, not latency |
| `enrichTimeoutMs` | 10,000 ms | none | unmeasured |
| `deliveryTimeoutMs` | 60,000 ms | eve's `send` returns once the turn is queued | unmeasured |
| `maxBodyBytes` | 1 MiB | Linear, Resend and PostHog webhook bodies are a few KB | unmeasured against real webhooks |
| `maxSkewMs` (Linear) | 60 s | Linear's documented webhook timestamp window | from the provider |
| `maxSkewMs` (Resend, Standard Webhooks, PostHog in `standard-webhooks` signing) | 5 min | the Svix libraries' tolerance; the Standard Webhooks spec names none | from the provider's library |
| `resend-inbound.maxEmailBytes` | 1 MiB | none | unmeasured |
| PostHog `signing` | `"header"` (a shared secret in `x-posthog-secret`, no timestamp, so no replay window) | PostHog's webhook destination sends a secret in a header you add to it | from the provider |
| Postgres `lockLeaseMs` (route locks) | 30 s | the outbox lease's value; renewed every 10 s while a drain works | unmeasured: only how long a crashed drain's route stays busy |
| Outbox sweep, busy recipient | retried every 100 ms for up to 5 s | another process holds the recipient while it sends, and sends only what it claimed | unmeasured: the inbox's busy retry, and short of a serverless function's timeout; after that the next sweep sends it |
| Postgres outbox lease | 30 s | none | unmeasured |
| Outbox `pacing` | 1 message per 15 min per recipient | the earlier engine's `pacingMs` | unmeasured |
| Outbox `digestAfterMs` | 1 hour | the earlier engine's `digestAfterMs` | unmeasured |
| Outbox `startQuiet` | 5 a day for the first 14 days | design section 7 says start quiet, with no number | unmeasured |
| Outbox `requiresApproval` | `["email"]` | AGENTS.md: customer email waits for a person's yes | a rule, not a number |
| Outbox `leaseMs` | 60 s, renewed every third of it while `approve` runs | longer than a provider call with its timeout | unmeasured |
| Outbox `sendTimeoutMs` | 30 s | half the lease | unmeasured |
| Outbox `dispatchLimit` | 100 | none | unmeasured |

## Triage eval

**Not run yet: there is no labelled set.** It needs real events in a ledger, labelled by a person. Running it with a live model spends money, so it waits for the owner's yes.

1. Export the events that reached triage, as the ledger stored them (after the `redact` hook):
   `node dist/cli.js export --url <agent's database> --tenant <tenant> --since 2026-12-01 > cases.jsonl`
   One in five events is held out as `test`, by a hash of its id, so the split stays the same on every export. Keep the file out of git: it holds real messages.
2. Fill `label.worth` (true or false) on each line, and `label.urgency` (`normal` or `high`) where it matters.
3. Run triage over the dev split:
   `node dist/cli.js triage --cases cases.jsonl --triage ./my-triage.js --split dev`
   The module's default export is the `Triage` function; an optional `spent()` export returns the running total spent, for cost per event.
4. It reports precision, recall, urgency agreement, cost per event, errors (counted as deliver, as the inbox does) and the ids of missed events. Tune on `dev` only, and report `test` once.
