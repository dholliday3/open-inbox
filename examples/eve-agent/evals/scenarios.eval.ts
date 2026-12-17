import { createHmac, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { defineEval } from "eve/evals";
import { equals } from "eve/evals/expect";
import { linearWebhook } from "../../../testing/scenarios/src/build.ts";
import { loadScenarios, parseDuration, type Scenario } from "../../../testing/scenarios/src/scenario.ts";
import { LINEAR_SECRET } from "../agent/lib/inbox.ts";

// The scenarios marked `eve: true`, replayed in real time through this agent's inbox channel and eve.
// `eve eval` runs from this package's folder and bundles this file, so the path is from the working directory.
const LIBRARY = resolve(process.cwd(), "../../testing/scenarios/scenarios");

interface State {
  batches: Array<{ id: string; status: string; sessionId: string | null }>;
  events: Array<{
    sourceEventId: string;
    batchId: string | null;
    status: string;
    trust: string;
    duplicates: number;
  }>;
}

const EXPECTS = ["deliveries", "sessions", "ledger", "refused"];
// The example inbox's settleMs (agent/lib/inbox.ts).
const SETTLE_MS = 500;
const LEDGER_FIELDS = ["status", "trust", "duplicates"];

/** What this agent's inbox can run: Linear only, deliver by default, no tenants or outbox. */
function problems(s: Scenario): string[] {
  const out: string[] = [];
  if (s.sources.join() !== "linear") out.push("sources other than linear");
  for (const key of [
    "rules",
    "defaultAction",
    "tenants",
    "outbox",
    "spend",
    "batch",
    "retry",
    "allowUnsigned",
    "trustedDomains",
    "until",
  ] as const) {
    if (s[key] !== undefined) out.push(key);
  }
  if (s.production === false) out.push("production: false");
  for (const key of Object.keys(s.expect)) if (!EXPECTS.includes(key)) out.push(`expect.${key}`);
  for (const [label, fields] of Object.entries(s.expect.ledger ?? {})) {
    for (const field of Object.keys(fields))
      if (!LEDGER_FIELDS.includes(field)) out.push(`expect.ledger.${label}.${field}`);
  }
  for (const step of s.timeline) {
    const w = "webhook" in step ? step.webhook : undefined;
    if (w && (w.tenant || w.signAs || w.unknownSource || w.unsigned || w.tooLarge || w.malformed)) {
      out.push(`webhook ${w.id}`);
    }
  }
  for (const step of s.timeline) if (!("webhook" in step)) out.push(`step ${Object.keys(step).join()}`);
  return out;
}

export default defineEval({
  description:
    "Each scenario marked eve: true gets the deliveries and sessions it expects through a real eve server.",
  timeoutMs: 300_000,
  async test(t) {
    for (const scenario of loadScenarios(LIBRARY).filter((s) => s.eve)) {
      const unsupported = problems(scenario);
      t.check(unsupported, equals([])).gate().label(`${scenario.id}:runs-through-eve`);
      if (unsupported.length > 0) continue;

      const prefix = `${randomUUID()}:`;
      const start = Date.now();
      const order = new Map<string, number>();
      const labelOf = new Map<string, string>();
      const routes = new Map<string, string>();
      const refused = new Map<string, string>();
      const sent = new Map<string, { raw: string; headers: Record<string, string> }>();
      for (const step of scenario.timeline) {
        if (!("webhook" in step)) continue;
        const wait = start + (step.at ? parseDuration(step.at) : 0) - Date.now();
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        const w = step.webhook;
        if (!order.has(w.id)) order.set(w.id, order.size);
        const built = linearWebhook(w, { start, order: order.get(w.id) ?? 0, prefix });
        labelOf.set(built.sourceEventId, w.id);
        routes.set(built.readableRoute, built.route);
        let request = w.replay ? sent.get(w.id) : undefined;
        if (!request) {
          const raw = JSON.stringify({
            webhookTimestamp: Date.now() - (w.stale ? 3_600_000 : 0),
            ...built.body,
          });
          request = {
            raw,
            headers: {
              "content-type": "application/json",
              "linear-delivery": built.delivery,
              "linear-event": String(built.body.type),
              "linear-signature": createHmac("sha256", w.forge ? "forged-secret" : LINEAR_SECRET)
                .update(raw)
                .digest("hex"),
            },
          };
        }
        if (!sent.has(w.id)) sent.set(w.id, request);
        const response = await t.target.fetch("/eve/v1/inbox/linear", {
          method: "POST",
          body: request.raw,
          headers: request.headers,
        });
        if (response.status !== 200) {
          const body = (await response.json()) as { error?: { code?: string } };
          refused.set(w.id, body.error?.code ?? `http_${response.status}`);
        }
      }

      const expected = scenario.expect.deliveries ?? [];
      const want = expected.reduce((n, d) => n + (d.times ?? 1), 0);
      const stateOf = async (readable: string) => {
        const route = routes.get(readable) ?? readable;
        return (await (
          await t.target.fetch(`/eve/v1/lab/state?routeKey=${encodeURIComponent(route)}`)
        ).json()) as State;
      };
      const turnsOn = async (readable: string) => {
        const state = await stateOf(readable);
        return state.batches
          .filter((b) => b.status === "delivered")
          .map((b) => ({
            sessionId: b.sessionId,
            events: state.events
              .filter((e) => e.batchId === b.id)
              .map((e) => labelOf.get(e.sourceEventId) ?? "?")
              .sort(),
          }));
      };
      const all = async () => {
        const out = new Map<string, Awaited<ReturnType<typeof turnsOn>>>();
        for (const readable of routes.keys()) out.set(readable, await turnsOn(readable));
        return out;
      };
      let seen = await all();
      for (let i = 0; i < 120 && [...seen.values()].flat().length < want; i++) {
        await new Promise((r) => setTimeout(r, 500));
        seen = await all();
      }
      // Wait out one more batching window, so a turn that lands late still shows up as unexpected.
      await new Promise((r) => setTimeout(r, SETTLE_MS + 1_000));
      seen = await all();

      const got = [...seen]
        .flatMap(([route, turns]) => turns.map((turn) => `${route} [${turn.events.join(", ")}]`))
        .sort();
      const expectedTurns = expected
        .flatMap((d) =>
          Array.from({ length: d.times ?? 1 }, () => `${d.route} [${[...d.events].sort().join(", ")}]`),
        )
        .sort();
      t.check(got, equals(expectedTurns)).gate().label(`${scenario.id}:deliveries`);
      t.check(Object.fromEntries(refused), equals(scenario.expect.refused ?? {}))
        .gate()
        .label(`${scenario.id}:refused`);
      const events = new Map<string, State["events"]>();
      for (const readable of routes.keys()) {
        for (const e of (await stateOf(readable)).events) {
          const label = labelOf.get(e.sourceEventId);
          if (label) events.set(label, [...(events.get(label) ?? []), e]);
        }
      }
      for (const [label, fields] of Object.entries(scenario.expect.ledger ?? {})) {
        for (const [field, value] of Object.entries(fields)) {
          const got = (events.get(label) ?? []).map((e) => e[field as keyof State["events"][number]]);
          t.check(got, equals([value]))
            .gate()
            .label(`${scenario.id}:ledger:${label}:${field}`);
        }
      }
      for (const [i, d] of expected.entries()) {
        if (!d.trust) continue;
        const trusts = d.events.flatMap((label) => (events.get(label) ?? []).map((e) => e.trust));
        t.check(trusts, equals(d.events.map(() => d.trust)))
          .gate()
          .label(`${scenario.id}:deliveries[${i}]:trust`);
      }
      for (const [route, n] of Object.entries(scenario.expect.sessions ?? {})) {
        const sessions = new Set((seen.get(route) ?? []).map((turn) => turn.sessionId));
        t.check(sessions.size, equals(n)).gate().label(`${scenario.id}:sessions:${route}`);
      }
    }
  },
});
