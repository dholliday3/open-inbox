# Operating rules

open-inbox gives AI agents an always-on inbox and outbox: events from any source are verified, recorded once, filtered, routed, batched and delivered to the agent runtime, and what the agent sends is paced, held, digested or approved. It's a TypeScript library on Postgres that plugs into eve first.

## Goal: drop into an agent

open-inbox installs into an eve agent the way Better Auth installs into an app: add one package, mount it in one file with config, set env vars, deploy. Judge every change against that.

- **One install, one mount.** `pnpm add @dholliday3/open-inbox-eve`, then `agent/extensions/inbox.ts` with config. The eve extension brings the channel, the sweep and the outbox tool, and creates its tables on first use. An adopter writes no channel, schedule or wiring files.
- **Both eve hosts, both tested.** Self-hosted eve (one long-running Node process: Dokku, a VM, a container) and eve on Vercel (functions freeze after the response, many warm instances, transaction-mode poolers such as Neon's `-pooler` URL or Supabase's port 6543). So nothing relies on a timer outliving the response, on a session-level Postgres lock or setting, or on a large pool per instance.
- **Builds without secrets.** `eve build` and `next build` load the mount with no env vars set. Config is read when first used, and a source whose secret isn't set is left out.
- **Config in code, changeable at runtime.** Rules in code merge with rules stored in Postgres, so changing what wakes the agent doesn't need a deploy.
- **Published, with one copy of eve.** Packages install from npm by name, with eve as a peer. Packed tarballs are only the fallback until then.
- **Other agents through adapters.** `core` takes a Web `Request` and a `RuntimeAdapter`, so any runtime can host it. eve is first. Another framework gets its own small adapter package, never a change to `core`.
- **Glue lives here.** When an adopter needs code to wire it in, that code belongs in this repo as an option or an adapter, and the adopter's part stays a config object.

## Read first

1. `docs/design.md`: what it is, how it works, and why.
2. `PLAN.md`: what to build next, the public API, and how each milestone is proven.
3. `docs/configuration.md`: every option, hook and extension point, and what can't be turned off.
4. `docs/evaluation.md`: test layers, scenarios, load tests, triage eval and gates.
5. `docs/context.md`: facts about eve, the sources and DBOS, and the decisions.

The design doc is the source of truth for behaviour, and the plan for order. If they disagree, follow the design doc and fix the plan in the same pull request.

## Guiding principles

1. **Don't rebuild the runtime.** Durable runs, sessions, timers and human-in-the-loop belong to the runtime (eve). open-inbox does what comes before a turn and after it.
2. **The ledger is the source of truth.** Write the event before acknowledging it. Drains read the ledger, never trust a wake signal, and record every decision with its reason.
3. **Exactly once to the agent.** Dedupe on the provider's id, use idempotency keys on delivery, and test it with real crashes.
4. **Verify everything that comes in.** A signature over the raw body for every source, timestamp checks, and no unsigned source in production.
5. **Quiet by default.** An unmatched event is kept, not delivered. New outbox destinations start with low budgets. The agent earns attention.
6. **Route by conversation, not by person.** A route key is what must be handled in order. Tenancy is optional and never mixes.
7. **Small footprint.** Postgres only. A new engine or dependency needs a measured reason (DBOS waits for its trigger in PLAN M9).
8. **A library, not a framework.** Everything is passed in, nothing reads the environment, options are validated at construction, and every matter of taste is an option or a hook.
9. **One source, one pack.** Adding a source means one verifier and one normaliser. No source gets its own path to the agent.
10. **No made-up numbers.** Batching windows, budgets, retries and pacing come from a measurement in `docs/defaults.md`, or from a named source (an earlier engine, a provider's docs) marked "unmeasured".
11. **Simple first.** Build the smallest thing that meets the milestone's "Done when".

## The loop

1. Take the next milestone in `PLAN.md`, or the task you were given.
2. Branch from `main`.
3. Build it. Every "Done when" item gets a named test or scenario. While you iterate, run only the checks for the packages you touch.
4. Tidy the files you touched, their callers and their tests.
5. Run `pnpm check`, plus the gates in evaluation section 7 that apply.
6. Do the manual checks the milestone names (in a test channel only), and record them in the pull request.
7. Open a pull request with what changed, what was proven, and what remains. Never merge it yourself; Daniel merges.

## Security rules

- **No secret, payload body or email content in logs.** Logs carry ids, sources, statuses and reasons.
- **Refusal tests first:** bad signature, stale timestamp, replay, unsigned in production, unknown source, cross-tenant, over budget.
- **Untrusted stays untrusted.** Outside email and form posts are labelled untrusted all the way to the runtime. Nothing marks an event trusted after the fact.
- **Approval for outward messages.** Customer email waits for a person's yes. That's a sensible default for any adopter.
- **Tenant in every key and query,** with a test.

## Code rules

- **TypeScript, strict.** No `any` in public types.
- **`core` depends only on Node built-ins.** Sources, Postgres, eve, the dispatchers and DBOS live in their own packages.
- **Handlers are `Request → Response`** and read the raw body before parsing.
- **Errors:** a typed `Refusal` with a `code` and a plain `message` that says what to do.
- **Comments:** only when truly needed, one line.
- **Pins:** exact versions for eve, `pg` and DBOS in development. eve's dev pin is the oldest release we support (1.0.0), since the published extension needs an agent on that eve or newer; raise it only when a feature needs it, and say so in the pull request. Published packages take eve as a peer (`*`, as eve's extension docs ask), so the agent has one copy. CI runs on the oldest, a recent and the newest eve. Commit the lockfile.

## Tests: high signal only

A test earns its place only if it can fail because of a real defect someone would care about, catches something nothing else catches, and checks behaviour.

- **Write:**
  - one test or scenario per "Done when" item;
  - one per refusal;
  - one regression scenario per bug, wherever it was found;
  - one storage conformance suite;
  - crash tests that kill a real process.
- **Don't write:** tests that restate the implementation, snapshots of large payloads, or a second happy path through the same branch.
- **Fake providers sign like the real ones.** Never call a real provider in tests; real providers are manual checks.

## Writing

Docs, errors, commit messages and pull requests: lead with the result, use plain words and short sentences, and prefer a name or a number to an adjective.

## Don't

- Rebuild sessions, timers or durable runs that the runtime has.
- Add Redis, a separate queue service or a second process to the default setup.
- Build the DBOS engine or firehose intake before PLAN M9's trigger.
- Post to Slack outside a test channel while testing.
- Repoint a webhook another service owns, or create keys in someone else's services, without asking.
- Push to `main`, merge a pull request, or publish to npm without Daniel's word.
