import {
  type Clock,
  DEFAULTS,
  type DeliveryInput,
  type DeliveryResult,
  type Inbox,
  type InboxEvent,
  type InboxOptions,
  isRefusal,
  memoryStorage,
  openInbox,
  type Rule,
  type RuntimeAdapter,
  type SourcePack,
  type Storage,
} from "@dholliday3/open-inbox-core";
import { eveRuntime } from "@dholliday3/open-inbox-eve/runtime";
import {
  fakeLinear,
  fakePostHog,
  fakeResend,
  fakeResendApi,
  linearSignature,
  newStandardSecret,
} from "@dholliday3/open-inbox-fakes";
import {
  type Dispatcher,
  memoryOutboxStorage,
  type Outbox,
  type OutboxMessage,
  openOutbox,
} from "@dholliday3/open-inbox-outbox";
import { linear, posthog, resendInbound } from "@dholliday3/open-inbox-sources";
import { SessionStrandedError } from "eve/channels";
import { linearWebhook, uuidOf } from "./build.js";
import { parseDuration, type Scenario, type Step, type Webhook } from "./scenario.js";

export interface Turn {
  tenant: string;
  route: string;
  sessionId: string;
  events: string[];
  /** Each event's trust as the runtime adapter received it. */
  trust: Record<string, string>;
  /** With `runtime: eve`: how many events the message eve got marks UNTRUSTED. */
  markedUntrusted?: number;
}

export interface ScenarioResult {
  failures: string[];
  turns: Turn[];
}

const START = Date.parse("2026-12-17T09:00:00Z");
const DEFAULT_TENANT = "default";
const LINEAR_SECRET = "scenario-linear-secret";
const POSTHOG_SECRET = "scenario-posthog-secret";
const RESEND_KEY = "re_scenario_key";
const MAIL_DOMAIN = "scenario.test";
const MAX_BODY_BYTES = DEFAULTS.maxBodyBytes;

/** A clock that moves only when the runner says, with timers owned by one inbox generation each. */
class ScenarioClock {
  private timers: Array<{ at: number; fn: () => void; id: number }> = [];
  private next = 0;
  time = START;

  owned(isDead: () => boolean): Clock {
    return {
      now: () => new Date(this.time),
      setTimer: (fn, ms) => {
        const id = this.next++;
        this.timers.push({ at: this.time + ms, fn: () => !isDead() && fn(), id });
        return () => {
          this.timers = this.timers.filter((t) => t.id !== id);
        };
      },
    };
  }

  async advanceTo(target: number, settle: () => Promise<void>): Promise<void> {
    await settle();
    for (;;) {
      const due = this.timers.filter((t) => t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.timers = this.timers.filter((t) => t.id !== due.id);
      this.time = Math.max(this.time, due.at);
      due.fn();
      await settle();
    }
    this.time = Math.max(this.time, target);
    await settle();
  }
}

interface Sent {
  raw: string;
  headers: Record<string, string>;
}

/** Runs one scenario on memory storage with a scripted clock and returns every broken expectation. */
export async function runScenario(scenario: Scenario): Promise<ScenarioResult> {
  const failures: string[] = [];
  const clock = new ScenarioClock();
  const storage = memoryStorage();
  const resendSecret = newStandardSecret();
  const resendApi = fakeResendApi(RESEND_KEY);
  const tenants = scenario.tenants ?? [];

  // Names for what the scenario talks about, both ways.
  const labelOfEvent = new Map<string, string>();
  const outboxIds = new Map<string, string>();
  const labelOfOutbox = new Map<string, string>();
  const readable = new Map<string, string>();
  const refused = new Map<string, string>();
  const firstSeen = new Map<string, number>();
  const captured = new Map<string, Sent>();

  const readableRoute = (route: string) => readable.get(route) ?? route;

  // The agent: sessions per route, deduped on the idempotency key the way eve dedupes a send.
  const turns: Turn[] = [];
  const turnByKey = new Map<string, string>();
  let sessionCount = 0;
  let runtimeDown = false;
  const stranded = new Set<string>();
  let crashArmed = false;
  let crashed: (() => void) | undefined;
  const crashSignal = new Promise<void>((resolve) => {
    crashed = resolve;
  });
  let didCrash = false;

  const labelOf = (e: InboxEvent) => labelOfEvent.get(e.id) ?? `?${e.sourceEventId}`;
  const record = (input: DeliveryInput, sessionId: string, message?: string) => {
    turns.push({
      tenant: input.batch.tenant,
      route: readableRoute(input.batch.routeKey),
      sessionId,
      events: input.events.map(labelOf).sort(),
      trust: Object.fromEntries(input.events.map((e) => [labelOf(e), e.trust])),
      ...(message === undefined ? {} : { markedUntrusted: message.match(/UNTRUSTED event/g)?.length ?? 0 }),
    });
  };
  const deliveryCalls = new Map<string, number>();

  const fakeAgent = async (input: DeliveryInput): Promise<DeliveryResult> => {
    const key = `open-inbox:${input.batch.tenant}:${input.batch.id}`;
    const seen = turnByKey.get(key);
    if (seen) return { sessionId: seen };
    const sessionId = input.route.sessionId ?? `s${++sessionCount}`;
    turnByKey.set(key, sessionId);
    record(input, sessionId);
    return { sessionId };
  };

  // With `runtime: eve`, the real eve adapter talks to a fake eve that dedupes and strands like eve 1.16.
  const pendingInput = new Map<string, DeliveryInput>();
  const eveSend =
    (sessionId: string | undefined) => async (message: string, options: { idempotencyKey?: string }) => {
      const key = options.idempotencyKey ?? "";
      const seen = turnByKey.get(key);
      if (seen) return { sessionId: seen, deliveryId: key };
      if (sessionId && stranded.has(sessionId))
        throw new SessionStrandedError({ eveVersion: "1.15.0" } as never);
      const id = sessionId ?? `s${++sessionCount}`;
      turnByKey.set(key, id);
      const input = pendingInput.get(key);
      if (input) record(input, id, message);
      return { sessionId: id, deliveryId: key };
    };
  const eve =
    scenario.runtime === "eve"
      ? eveRuntime({
          destination: (route) => ({ channel: "lab" as never, target: { route: route.routeKey } }),
        })
      : undefined;
  eve?.bind({
    to: ((_channel: unknown, _target: unknown) => ({ send: eveSend(undefined) })) as never,
    attachSession: ((sessionId: string) => ({
      send: eveSend(sessionId),
      end: async () => ({ sessionId, deliveryId: "end" }),
    })) as never,
  });

  const runtimeFor = (): RuntimeAdapter => ({
    async deliver(input) {
      for (const e of input.events) deliveryCalls.set(e.id, (deliveryCalls.get(e.id) ?? 0) + 1);
      if (runtimeDown) throw new Error("runtime unavailable");
      let result: DeliveryResult;
      if (eve) {
        pendingInput.set(`open-inbox:${input.batch.tenant}:${input.batch.id}`, input);
        result = await eve.deliver(input);
      } else {
        result = await fakeAgent(input);
      }
      if (crashArmed) {
        crashArmed = false;
        didCrash = true;
        crashed?.();
        await new Promise(() => {});
      }
      return result;
    },
  });

  // Sources, built the way an app builds them, signed like the providers.
  const unsigned = new Set(scenario.allowUnsigned ?? []);
  // With tenants, each tenant has its own secret, so one tenant's signature can't pass as another's.
  const perTenant = <T>(make: (tenant: string) => T): Record<string, T> =>
    Object.fromEntries(tenants.map((t) => [t, make(t)]));
  const tenantResend = perTenant(() => newStandardSecret());
  const secretOf = (source: Webhook["source"], tenant: string): string => {
    if (tenants.length === 0 || !tenants.includes(tenant))
      return { linear: LINEAR_SECRET, posthog: POSTHOG_SECRET, "resend-inbound": resendSecret }[source];
    if (source === "linear") return `${LINEAR_SECRET}-${tenant}`;
    if (source === "posthog") return `${POSTHOG_SECRET}-${tenant}`;
    return tenantResend[tenant] as string;
  };
  const secretFor = (source: Webhook["source"]) =>
    tenants.length === 0 ? secretOf(source, DEFAULT_TENANT) : perTenant((t) => secretOf(source, t));
  const packs: Record<Webhook["source"], () => SourcePack> = {
    linear: () => linear(unsigned.has("linear") ? { allowUnsigned: true } : { secret: secretFor("linear") }),
    posthog: () =>
      posthog(unsigned.has("posthog") ? { allowUnsigned: true } : { secret: secretFor("posthog") }),
    "resend-inbound": () =>
      resendInbound({
        ...(unsigned.has("resend-inbound")
          ? { allowUnsigned: true as const }
          : { secret: secretFor("resend-inbound") }),
        apiKey: RESEND_KEY,
        fetch: resendApi.fetch,
        trustedDomains: scenario.trustedDomains ?? [],
      }),
  };

  const base = (): Omit<InboxOptions, "storage" | "runtime" | "clock"> => ({
    sources: scenario.sources.map((name) => packs[name]()),
    production: scenario.production ?? true,
    ...(scenario.rules ? { rules: scenario.rules as Rule[] } : {}),
    defaultAction: scenario.defaultAction ?? "deliver",
    ...(scenario.batch ? { batch: durations(scenario.batch) } : {}),
    ...(scenario.spend ? { spend: scenario.spend } : {}),
    ...(scenario.retry ? { retry: scenario.retry } : {}),
    ...(tenants.length > 0
      ? {
          tenancy: {
            from: (request: Request) => {
              const t = request.headers.get("x-tenant") ?? "";
              return tenants.includes(t) ? t : undefined;
            },
          },
        }
      : {}),
  });

  let generation = 0;
  let inbox: Inbox;
  const open = (store: Storage): Inbox => {
    const mine = ++generation;
    return openInbox({
      ...base(),
      storage: store,
      runtime: runtimeFor(),
      clock: clock.owned(() => generation !== mine),
    });
  };
  try {
    inbox = open(storage);
  } catch (error) {
    if (!isRefusal(error)) throw error;
    refused.set("open", error.code);
    checkRefused(scenario, refused, failures);
    return { failures: failures.concat(unexpectedOpenRefusal(scenario)), turns };
  }

  // A drain that died mid-delivery: its route lock dies with it, so the restarted inbox may take the route.
  const restart = async () => {
    const held = new Set<string>();
    for (const t of tenants.length > 0 ? tenants : [DEFAULT_TENANT]) {
      const { events } = await inbox.inspect({ tenant: t, status: ["delivering"], limit: 10_000 });
      for (const e of events) if (e.routeKey) held.add(JSON.stringify([t, e.routeKey]));
    }
    const restarted = new Proxy(storage, {
      get(target, prop, receiver) {
        if (prop === "withRouteLock") {
          const lock = target.withRouteLock.bind(target);
          return (tenant: string, key: string, fn: () => Promise<unknown>) =>
            held.has(JSON.stringify([tenant, key]))
              ? fn().then((value) => ({ acquired: true as const, value }))
              : lock(tenant, key, fn as never);
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as Storage;
    inbox = open(restarted);
    await inbox.sweep();
  };

  let restarted = false;
  let outbox: Outbox | undefined;
  const settle = async () => {
    for (;;) {
      await Promise.race([inbox.idle(), crashSignal]);
      if (didCrash && !restarted) {
        restarted = true;
        await restart();
        continue;
      }
      break;
    }
    if (outbox) await outbox.sweep();
  };

  // The outbox, with recording dispatchers.
  const dispatched: Array<{ destination: string; message: OutboxMessage; at: number }> = [];
  if (scenario.outbox) {
    const o = scenario.outbox;
    const destinations: Record<string, Dispatcher> = {};
    for (const name of o.destinations) {
      destinations[name] = {
        kind: name,
        async send({ message }) {
          dispatched.push({ destination: name, message: structuredClone(message), at: clock.time });
          return { providerMessageId: `p-${dispatched.length}` };
        },
      };
    }
    outbox = openOutbox({
      storage: memoryOutboxStorage(),
      destinations,
      requiresApproval: o.requiresApproval ?? [],
      approve: async () => "pending",
      ...(o.quietHours ? { quietHours: o.quietHours } : {}),
      pacing:
        o.pacing === false || o.pacing === undefined
          ? false
          : { messages: o.pacing.messages, perMs: parseDuration(o.pacing.per) },
      ...(o.digestAfter ? { digestAfterMs: parseDuration(o.digestAfter) } : {}),
      startQuiet: o.startQuiet ?? false,
      clock: clock.owned(() => false),
    });
  }

  const linearFake = fakeLinear(LINEAR_SECRET);
  const posthogFake = fakePostHog(POSTHOG_SECRET);
  const resendFake = fakeResend(resendSecret);

  const build = async (w: Webhook): Promise<Sent> => {
    if (w.replay) {
      const first = captured.get(w.id);
      if (!first) throw new Error(`${scenario.id}: webhook ${w.id} is a replay of nothing sent yet`);
      return first;
    }
    if (!firstSeen.has(w.id)) firstSeen.set(w.id, firstSeen.size);
    const order = firstSeen.get(w.id) ?? 0;
    const at = new Date(clock.time - (w.stale ? 3_600_000 : 0));
    const signWith = w.forge
      ? "forged-secret"
      : tenants.length > 0
        ? secretOf(w.source, w.signAs ?? w.tenant ?? "")
        : undefined;
    let request: Request;
    if (w.source === "linear") {
      const built = linearWebhook(w, { start: START, order });
      readable.set(built.route, built.readableRoute);
      request = linearFake.request(built.body, {
        at,
        delivery: built.delivery,
        ...(signWith ? { signWith } : {}),
      });
    } else if (w.source === "posthog") {
      if (w.fixture !== "event") throw new Error(`${scenario.id}: unknown posthog fixture ${w.fixture}`);
      request = posthogFake.event(
        {
          uuid: uuidOf(`posthog:${w.id}`),
          event: w.event ?? "$exception",
          timestamp: new Date(clock.time).toISOString(),
          properties: { $exception_message: w.text ?? "TypeError" },
        },
        { at, ...(signWith ? { signWith } : {}) },
      );
    } else {
      if (w.fixture !== "email")
        throw new Error(`${scenario.id}: unknown resend-inbound fixture ${w.fixture}`);
      const emailId = uuidOf(`email:${w.id}`);
      const from = w.from ?? "Ann <ann@customer.example>";
      const thread = w.thread ?? w.id;
      readable.set(`email:thread:${thread}@${MAIL_DOMAIN}`, `email:thread:${thread}`);
      resendApi.add(emailId, {
        from,
        subject: w.text ?? "Hello",
        text: w.text ?? "Hello",
        headers: {
          from: w.spoof ? "Ann <ann@elsewhere.example>" : from,
          ...(thread !== w.id ? { references: `<${thread}@${MAIL_DOMAIN}>` } : {}),
        },
        authentication: { spf: "pass", dkim: "pass", dmarc: w.spoof ? "fail" : "pass" },
      });
      request = resendFake.emailReceived(
        {
          email_id: emailId,
          from,
          message_id: `<${w.id}@${MAIL_DOMAIN}>`,
          subject: w.text ?? "Hello",
          to: ["agent@agent.test"],
        },
        { at, id: `msg_${uuidOf(`svix:${w.id}`).replaceAll("-", "")}`, ...(signWith ? { signWith } : {}) },
      );
    }
    const headers: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      headers[key] = value;
    });
    if (w.unsigned) {
      for (const key of ["linear-signature", "x-posthog-secret", "svix-signature"]) delete headers[key];
    }
    if (w.tenant) headers["x-tenant"] = w.tenant;
    let raw = await request.text();
    if (w.tooLarge) raw = `${raw.slice(0, -1)},"padding":"${"x".repeat(MAX_BODY_BYTES)}"}`;
    if (w.malformed) raw = "not json";
    if ((w.tooLarge || w.malformed) && headers["linear-signature"]) {
      headers["linear-signature"] = linearSignature(signWith ?? secretOf("linear", DEFAULT_TENANT), raw);
    }
    return { raw, headers };
  };

  const webhook = async (w: Webhook) => {
    const tenant = w.tenant ?? DEFAULT_TENANT;
    const before = new Set((await inbox.inspect({ tenant, limit: 10_000 })).events.map((e) => e.id));
    const sent = await build(w);
    if (!captured.has(w.id)) captured.set(w.id, sent);
    const request = new Request(`https://agent.test/eve/v1/inbox/${w.source}`, {
      method: "POST",
      body: sent.raw,
      headers: sent.headers,
    });
    const response = await inbox.handle(request, { source: w.unknownSource ? "nowhere" : w.source });
    const body = (await response.json()) as { error?: { code?: string } };
    if (response.status !== 200) {
      refused.set(w.id, body.error?.code ?? `http_${response.status}`);
      return;
    }
    for (const event of (await inbox.inspect({ tenant, limit: 10_000 })).events) {
      if (!before.has(event.id) && !labelOfEvent.has(event.id)) labelOfEvent.set(event.id, w.id);
    }
  };

  const step = async (s: Step) => {
    if ("webhook" in s) return webhook(s.webhook);
    if ("crash" in s) {
      crashArmed = true;
      return;
    }
    if ("runtime" in s) {
      runtimeDown = s.runtime === "down";
      return;
    }
    if ("strand" in s) {
      if (!eve) throw new Error(`${scenario.id}: strand needs runtime: eve`);
      const route = [...readable].find(([, name]) => name === s.strand)?.[0] ?? s.strand;
      const session = sessionsOf(turns, readableRoute(route)).at(-1);
      if (!session) throw new Error(`${scenario.id}: strand ${s.strand} has no session yet`);
      stranded.add(session);
      return;
    }
    if (!outbox) throw new Error(`${scenario.id}: send and decide need an outbox`);
    if ("send" in s) {
      const m = await outbox.send({
        destination: s.send.destination,
        recipient: s.send.recipient,
        body: s.send.body,
        urgency: s.send.urgency ?? "normal",
        idempotencyKey: s.send.id,
      });
      outboxIds.set(s.send.id, m.id);
      labelOfOutbox.set(m.id, s.send.id);
      await outbox.dispatch({ ids: [m.id] });
      return;
    }
    const id = outboxIds.get(s.decide.id);
    if (!id) throw new Error(`${scenario.id}: decide ${s.decide.id} names no message sent`);
    await outbox.decide({ id, answer: s.decide.answer, by: "scenario" });
  };

  for (const s of scenario.timeline) {
    await clock.advanceTo(START + (s.at ? parseDuration(s.at) : 0), settle);
    await step(s);
    await settle();
  }
  await clock.advanceTo(clock.time + parseDuration(scenario.until ?? "5m"), settle);

  // Checks.
  const expect = scenario.expect;
  if (scenario.timeline.some((s) => "crash" in s) && !didCrash) {
    failures.push("crash: the drain was set to die, but no delivery ran after it");
  }
  checkRefused(scenario, refused, failures);
  if (expect.deliveries) {
    const matched = new Set<number>();
    expect.deliveries.forEach((d, i) => {
      const tenant = d.tenant ?? DEFAULT_TENANT;
      const want = [...d.events].sort();
      const onRoute = turns.filter((t) => t.route === d.route && t.tenant === tenant);
      const hits = onRoute.filter((t) => same(t.events, want));
      turns.forEach((t, j) => {
        if (t.route === d.route && t.tenant === tenant && same(t.events, want)) matched.add(j);
      });
      const times = d.times ?? 1;
      if (d.trust) {
        for (const t of hits) {
          const wrong = t.events.filter((label) => t.trust[label] !== d.trust);
          if (wrong.length > 0)
            failures.push(
              `deliveries[${i}].trust: expected ${d.trust}, but the runtime got [${wrong.map((l) => `${l} as ${t.trust[l]}`).join(", ")}]`,
            );
          if (
            d.trust === "untrusted" &&
            t.markedUntrusted !== undefined &&
            t.markedUntrusted !== t.events.length
          )
            failures.push(
              `deliveries[${i}].trust: the message eve got marks ${t.markedUntrusted} of ${t.events.length} event(s) UNTRUSTED`,
            );
        }
      }
      if (hits.length !== times) {
        failures.push(
          `deliveries[${i}]: expected ${d.route}${tenant === DEFAULT_TENANT ? "" : ` (${tenant})`} to get [${want.join(", ")}] ${times} time(s), got ${hits.length}. Turns on that route: ${describe(onRoute)}`,
        );
      }
    });
    turns.forEach((t, j) => {
      if (!matched.has(j)) {
        failures.push(
          `unexpected delivery: ${t.route}${t.tenant === DEFAULT_TENANT ? "" : ` (${t.tenant})`} got [${t.events.join(", ")}]`,
        );
      }
    });
  }
  if (expect.ledger) {
    const events = new Map<string, InboxEvent[]>();
    for (const t of tenants.length > 0 ? tenants : [DEFAULT_TENANT]) {
      for (const e of (await inbox.inspect({ tenant: t, limit: 10_000 })).events) {
        const label = labelOfEvent.get(e.id);
        if (label) events.set(label, [...(events.get(label) ?? []), e]);
      }
    }
    for (const [label, want] of Object.entries(expect.ledger)) {
      const got = events.get(label);
      if (!got || got.length === 0) {
        failures.push(
          `ledger.${label}: event ${label} isn't in the ledger${refused.has(label) ? ` (refused: ${refused.get(label)})` : ""}`,
        );
        continue;
      }
      for (const [field, value] of Object.entries(want)) {
        const actual = got.map((e) =>
          field === "attempts" ? (deliveryCalls.get(e.id) ?? 0) : e[field as keyof InboxEvent],
        );
        if (!actual.every((a) => a === value)) {
          failures.push(
            `ledger.${label}.${field}: expected ${value}, got ${actual.join(", ")} (event ${label})`,
          );
        }
      }
    }
  }
  if (expect.sessions) {
    for (const [route, n] of Object.entries(expect.sessions)) {
      const got = sessionsOf(turns, route).length;
      if (got !== n) failures.push(`sessions.${route}: expected ${n} session(s), got ${got}`);
    }
  }
  if (expect.outbox) {
    const ids = [...outboxIds.values()];
    const messages = outbox ? (await outbox.inspect({ ids })).messages : [];
    for (const [label, want] of Object.entries(expect.outbox)) {
      const m = messages.find((x) => x.id === outboxIds.get(label));
      if (!m) {
        failures.push(`outbox.${label}: message ${label} was never sent to the outbox`);
        continue;
      }
      if (m.status !== want.status)
        failures.push(`outbox.${label}.status: expected ${want.status}, got ${m.status} (message ${label})`);
      if (want.reason !== undefined && m.reason !== want.reason) {
        failures.push(`outbox.${label}.reason: expected ${want.reason}, got ${m.reason} (message ${label})`);
      }
    }
  }
  if (expect.sent) {
    const got = dispatched.map(({ message, at }) => ({
      at,
      recipient: message.recipient,
      kind: message.kind,
      messages: (message.kind === "digest" ? message.memberIds : [message.id])
        .map((id) => labelOfOutbox.get(id) ?? `?${id}`)
        .sort(),
    }));
    const left = [...got];
    expect.sent.forEach((want, i) => {
      const messages = [...want.messages].sort();
      const at = left.findIndex(
        (g) =>
          g.recipient === want.recipient && same(g.messages, messages) && (want.kind ?? "message") === g.kind,
      );
      const notBefore = want.notBefore === undefined ? undefined : START + parseDuration(want.notBefore);
      const early = at === -1 || notBefore === undefined ? undefined : left[at];
      if (early && notBefore !== undefined && early.at < notBefore) {
        failures.push(
          `sent[${i}]: [${messages.join(", ")}] went ${Math.round((early.at - START) / 60_000)}m after the start, before ${want.notBefore}`,
        );
      }
      if (at === -1) {
        failures.push(
          `sent[${i}]: expected ${want.kind ?? "message"} [${messages.join(", ")}] to ${want.recipient}, got ${got.map((g) => `${g.kind} [${g.messages.join(", ")}] to ${g.recipient}`).join("; ") || "nothing sent"}`,
        );
      } else left.splice(at, 1);
    });
    for (const g of left)
      failures.push(`unexpected send: ${g.kind} [${g.messages.join(", ")}] to ${g.recipient}`);
  }
  return { failures, turns };
}

function checkRefused(scenario: Scenario, refused: Map<string, string>, failures: string[]): void {
  const want = scenario.expect.refused ?? {};
  for (const [label, code] of Object.entries(want)) {
    const got = refused.get(label);
    if (got !== code)
      failures.push(`refused.${label}: expected ${code}, got ${got ?? "accepted"} (event ${label})`);
  }
  for (const [label, code] of refused) {
    if (!(label in want)) failures.push(`unexpected refusal: ${label} was refused with ${code}`);
  }
}

function unexpectedOpenRefusal(scenario: Scenario): string[] {
  const rest = Object.keys(scenario.expect).filter((k) => k !== "refused");
  return rest.length > 0 ? [`the inbox refused to open, so ${rest.join(", ")} can't be met`] : [];
}

function durations(batch: Record<string, number | string>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(batch))
    out[key] = typeof value === "string" ? parseDuration(value) : value;
  return out;
}

function sessionsOf(turns: Turn[], route: string): string[] {
  return [...new Set(turns.filter((t) => t.route === route).map((t) => t.sessionId))];
}

function same(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function describe(turns: Turn[]): string {
  return turns.length === 0 ? "none" : turns.map((t) => `[${t.events.join(", ")}]`).join(", ");
}
