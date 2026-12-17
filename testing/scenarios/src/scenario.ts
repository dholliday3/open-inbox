import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";

export type Webhook = {
  source: "linear" | "posthog" | "resend-inbound";
  /** linear: issue-created, issue-updated, comment-created; posthog: event; resend-inbound: email. */
  fixture: string;
  /** The scenario's name for this event. Sending the same id again sends the same event (a provider retry). */
  id: string;
  /** linear: the issue's identifier, for example ENG-1. Its route reads `linear:issue:ENG-1`. */
  issue?: string;
  /** linear: seconds after the scenario starts for the subject's `updatedAt`. Default: the order ids first appear. */
  version?: number;
  priority?: number;
  /** linear: sent by an integration, not a person. */
  bot?: boolean;
  /** posthog: the event name. Default `$exception`. */
  event?: string;
  /** resend-inbound: the sender, for example `Ann <ann@acme.com>`. */
  from?: string;
  /** resend-inbound: the thread's root; replies share it. Default the email's own id. Its route reads `email:thread:<thread>`. */
  thread?: string;
  /** resend-inbound: DMARC fails and the header sender differs. */
  spoof?: boolean;
  text?: string;
  /** Sent with the `x-tenant` header. */
  tenant?: string;
  /** Signed with the wrong secret. */
  forge?: boolean;
  /** Signed an hour ago. */
  stale?: boolean;
  /** Sent with no signature header. */
  unsigned?: boolean;
  /** Re-sends the exact bytes captured the first time this id was sent, signature and timestamp included. */
  replay?: boolean;
  /** Sent to a source name the inbox doesn't have. */
  unknownSource?: boolean;
  /** Signed with this tenant's secret, whatever `tenant` says. */
  signAs?: string;
  /** A body over the inbox's size limit. */
  tooLarge?: boolean;
  /** A correctly signed body that isn't JSON. */
  malformed?: boolean;
};

export type Step = { at?: string } & (
  | { webhook: Webhook }
  | { crash: "drain" }
  | { runtime: "down" | "up" }
  | { strand: string }
  | {
      send: { id: string; destination: string; recipient: string; body: string; urgency?: "normal" | "high" };
    }
  | { decide: { id: string; answer: "yes" | "no" } }
);

export interface DeliveryExpectation {
  route: string;
  events: string[];
  times?: number;
  tenant?: string;
  /** Every event in the turn reached the runtime with this trust. */
  trust?: "internal" | "untrusted";
}

export interface OutboxConfig {
  destinations: string[];
  requiresApproval?: string[];
  quietHours?: Array<{
    destination?: string;
    recipient?: string;
    timeZone: string;
    start: number;
    end: number;
  }>;
  /** `false` turns pacing off. */
  pacing?: { messages: number; per: string } | false;
  digestAfter?: string;
  startQuiet?: { perDay: number; days: number } | false;
}

export interface Scenario {
  id: string;
  file?: string;
  description?: string;
  sources: Array<Webhook["source"]>;
  /** Also run this scenario through `eve eval` (L4). */
  eve?: boolean;
  runtime?: "fake" | "eve";
  /** Default true. */
  production?: boolean;
  /** Sources built with `allowUnsigned: true`. */
  allowUnsigned?: Array<Webhook["source"]>;
  /** With tenants, a request's tenant comes from `x-tenant`; another value is refused. */
  tenants?: string[];
  rules?: unknown[];
  defaultAction?: "deliver" | "keep" | "drop";
  batch?: Record<string, number | string>;
  spend?: { turnsPerRoutePerHour?: number; turnsPerSourcePerHour?: number };
  trustedDomains?: string[];
  outbox?: OutboxConfig;
  retry?: { attempts?: number; baseMs?: number };
  /** How long to keep the clock running after the last step. Default 5m. */
  until?: string;
  timeline: Step[];
  expect: {
    deliveries?: DeliveryExpectation[];
    refused?: Record<string, string>;
    /** Fields of the ledger row (status, reason, rule, trust, duplicates, tenant, urgency), plus `attempts`: runtime calls that carried the event. */
    ledger?: Record<string, Record<string, string | number | null>>;
    sessions?: Record<string, number>;
    outbox?: Record<string, { status: string; reason?: string }>;
    /** `notBefore`: dispatched no earlier than this long after the start. */
    sent?: Array<{ recipient: string; messages: string[]; kind?: string; notBefore?: string }>;
  };
}

const STEP_KINDS = ["webhook", "crash", "runtime", "strand", "send", "decide"];

const SCENARIO_KEYS = [
  "id",
  "description",
  "sources",
  "eve",
  "runtime",
  "production",
  "allowUnsigned",
  "tenants",
  "rules",
  "defaultAction",
  "batch",
  "spend",
  "trustedDomains",
  "outbox",
  "retry",
  "until",
  "timeline",
  "expect",
];
const WEBHOOK_KEYS = [
  "source",
  "fixture",
  "id",
  "issue",
  "version",
  "priority",
  "bot",
  "event",
  "from",
  "thread",
  "spoof",
  "text",
  "tenant",
  "signAs",
  "forge",
  "stale",
  "unsigned",
  "replay",
  "unknownSource",
  "tooLarge",
  "malformed",
];
const EXPECT_KEYS = ["deliveries", "refused", "ledger", "sessions", "outbox", "sent"];
const DELIVERY_KEYS = ["route", "events", "times", "tenant", "trust"];
const LEDGER_FIELDS = ["status", "reason", "rule", "trust", "duplicates", "tenant", "urgency", "attempts"];
const SENT_KEYS = ["recipient", "messages", "kind", "notBefore"];
const OUTBOX_KEYS = ["destinations", "requiresApproval", "quietHours", "pacing", "digestAfter", "startQuiet"];
const SEND_KEYS = ["id", "destination", "recipient", "body", "urgency"];

function only(value: unknown, keys: string[], where: string): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(`${where}: must be a map`);
  for (const key of Object.keys(value)) {
    if (!keys.includes(key))
      throw new Error(`${where}: unknown key "${key}"; expected one of ${keys.join(", ")}`);
  }
}

/** Parses and checks one scenario; a malformed one fails loudly rather than passing by doing nothing. */
export function parseScenario(text: string, file?: string): Scenario {
  const doc = parse(text) as Scenario;
  const where = file ?? doc?.id ?? "scenario";
  if (!doc || typeof doc.id !== "string") throw new Error(`${where}: needs an id`);
  only(doc, SCENARIO_KEYS, where);
  if (!Array.isArray(doc.sources) || doc.sources.length === 0) throw new Error(`${where}: needs sources`);
  if (!Array.isArray(doc.timeline) || doc.timeline.length === 0)
    throw new Error(`${where}: needs a timeline`);
  if (!doc.expect || Object.keys(doc.expect).length === 0) throw new Error(`${where}: needs expect`);
  only(doc.expect, EXPECT_KEYS, `${where}: expect`);
  doc.expect.deliveries?.forEach((d, i) => {
    only(d, DELIVERY_KEYS, `${where}: expect.deliveries[${i}]`);
  });
  for (const [label, fields] of Object.entries(doc.expect.ledger ?? {}))
    only(fields, LEDGER_FIELDS, `${where}: expect.ledger.${label}`);
  doc.expect.sent?.forEach((d, i) => {
    only(d, SENT_KEYS, `${where}: expect.sent[${i}]`);
    if (d.notBefore !== undefined) parseDuration(d.notBefore, `${where}: expect.sent[${i}].notBefore`);
  });
  if (doc.outbox) only(doc.outbox, OUTBOX_KEYS, `${where}: outbox`);
  if (doc.until !== undefined) parseDuration(doc.until, `${where}: until`);
  let last = 0;
  doc.timeline.forEach((step, i) => {
    const kinds = Object.keys(step).filter((k) => k !== "at");
    if (kinds.length !== 1 || !STEP_KINDS.includes(kinds[0] as string)) {
      throw new Error(`${where}: timeline[${i}] must have one of ${STEP_KINDS.join(", ")}`);
    }
    if ("webhook" in step) only(step.webhook, WEBHOOK_KEYS, `${where}: timeline[${i}].webhook`);
    if ("send" in step) only(step.send, SEND_KEYS, `${where}: timeline[${i}].send`);
    if (step.at !== undefined) {
      const at = parseDuration(step.at, `${where}: timeline[${i}].at`);
      if (at < last)
        throw new Error(`${where}: timeline[${i}].at (${step.at}) is earlier than the step before it`);
      last = at;
    }
  });
  return file ? { ...doc, file } : doc;
}

export function loadScenarios(dir: string): Scenario[] {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml"))
    .sort()
    .map((f) => parseScenario(readFileSync(join(dir, f), "utf8"), f));
}

/** `500ms`, `2s`, `15m`, `1h` → milliseconds. */
export function parseDuration(value: string, where = "duration"): number {
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(String(value).trim());
  if (!match) throw new Error(`${where}: "${value}" isn't a duration like 2s, 15m or 1h`);
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 }[match[2] as "ms" | "s" | "m" | "h"];
  return Number(match[1]) * unit;
}
