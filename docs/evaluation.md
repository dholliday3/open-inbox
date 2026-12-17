# How we know it works

## 1. What "good" means

| Property | The failure | Metric | Bar |
|---|---|---|---|
| **Exactly once** | An event is lost, or reaches the agent twice | Lost and duplicated deliveries under crash, retry and concurrency tests | **0**, a release gate |
| **Authentic** | A forged or replayed request reaches the agent | Refusals in the abuse table | **0** accepted, a release gate |
| **Contained** | One tenant's event reaches another's route | Cross-tenant deliveries | **0**, a release gate |
| **Signal** | Noise burns turns, or real events are dropped | Triage precision and recall of "worth a turn" on labelled events; the share of events that reach a turn | Reported; a recall drop blocks a release |
| **Latency** | The agent hears too late | Receipt-to-delivery p50 and p95, minus the settle window | Reported per engine |
| **Throughput and churn** | The database slows the app | Ingest and drain rate; dead tuples and WAL per 1,000 events | Reported; this sets when to move to a separate Postgres |
| **Restraint outward** | The agent spams people | Messages per recipient per day; held, merged and approved counts | Inside the configured budgets |
| **Cost** | It costs more than it's worth | Model dollars per 1,000 events, for triage and turns | Reported |

## 2. Test layers

| Layer | What it proves | Runs |
|---|---|---|
| **L1 Unit and refusals** | Each operation, each refusal, and the abuse table | every PR |
| **L2 Integration** | Postgres engine: locks, wake, sweep, crash in the middle; the storage conformance suite | every PR |
| **L3 Scenarios** | Whole timelines (section 3) with a fake runtime and a scripted clock | every PR |
| **L4 End to end through eve** | The same scenarios through `examples/eve-agent` and `eve eval`, with a scripted model | every PR |
| **L5 Load** | Ingest and drain rates, latency and churn on a local Postgres | on demand; before a release |
| **L6 Triage eval** | Precision and recall on labelled real events | on demand, once Dwight has a few weeks of events |
| **L7 Real surface** | Dwight in #dwight-lab, as a person sees it | each milestone that changes what people see |

**Crash tests are real, not mocked.** They kill the drain process between "delivered to the runtime" and "marked delivered", then check that the retry carries the same idempotency key and that the runtime sees it once.

## 3. Scenarios

A YAML timeline drives L3 and L4:

```yaml
id: linear-burst-one-batch
sources: [linear]
rules:
  - { name: bugs, match: { type: linear.issue.updated }, then: deliver }
timeline:
  - at: 0s
    webhook: { source: linear, fixture: issue-updated, delivery: d1, issue: ENG-1 }
  - at: 1s
    webhook: { source: linear, fixture: issue-updated, delivery: d2, issue: ENG-1 }
  - at: 1s
    webhook: { source: linear, fixture: issue-updated, delivery: d2, issue: ENG-1 }   # a retry
  - at: 1s
    webhook: { source: linear, fixture: issue-updated, delivery: d3, issue: ENG-2 }
  - at: 2s
    crash: drain
expect:
  deliveries:
    - { route: "linear:issue:ENG-1", events: [d1, d2], times: 1 }
    - { route: "linear:issue:ENG-2", events: [d3], times: 1 }
  ledger: { d2: { duplicates: 1 } }
```

**The starting library,** about 25 scenarios:
- each Connie R9 test;
- each refusal;
- each source pack;
- an untrusted email;
- a stranded session;
- quiet hours;
- a digest;
- an approval;
- cross-tenant isolation.

Every bug found anywhere becomes a scenario.

## 4. Load tests

`packages/bench` drives synthetic events at set rates into a local Postgres and reports:
- ingest rate;
- drain rate;
- p50 and p95 latency;
- dead tuples and WAL bytes per 1,000 events;
- the rate at which p95 passes the settle window.

It reports the same for the DBOS engine once it exists.

**These numbers decide the scaling steps** in design section 11: move to a separate Postgres, add processes, or put a log in front. They replace the published benchmarks, which disagree with each other.

## 5. Triage eval

1. Export a few weeks of Dwight's ledger: the events that reached triage, without payload fields marked private.
2. Daniel or Tim labels a sample: "worth a turn" or not, and urgency.
3. Report triage precision, recall and cost per event against those labels.

Recall matters more than precision: a missed customer email costs more than a wasted turn.

The labelled set is the dev split. Keep a held-out test split, and never tune triage on it.

## 6. Real-surface checks

In #dwight-lab only (`C0CSZTVV91V`, ServicePro workspace). Record what you did and saw in the pull request, with screenshots:
- a real Linear issue and comment;
- a real email to Dwight's address;
- a PostHog test event;
- a forged request;
- an outbox message that needs a yes.

## 7. Gates

| When | Must pass |
|---|---|
| **Every PR** | L1–L4 |
| **PRs touching the engine, batching or delivery** | The above, plus L5, with the numbers in the PR |
| **PRs touching triage defaults** | The above, plus L6 on the dev split |
| **Release** | Everything, with exactly-once, authenticity and containment at 0 |
