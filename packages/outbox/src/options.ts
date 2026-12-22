import {
  type Clock,
  DEFAULTS,
  type JsonObject,
  type Logger,
  OpenInboxError,
  type Refusal,
  systemClock,
} from "@dholliday3/open-inbox-core";
import { OUTBOX_DEFAULTS } from "./defaults.js";
import type { Dispatcher, OutboxStorage } from "./interfaces.js";
import { isTimeZone, type QuietHours } from "./quiet-hours.js";
import type { OutboxMessage } from "./types.js";

/**
 * `yes` sends, `no` declines for good. `pending` parks the message in `waiting_approval` until the app
 * calls `outbox.decide(...)`, for example when a person answers in Slack or through eve's human-in-the-loop.
 */
export type ApprovalAnswer = "yes" | "no" | "pending";

export interface PacingOptions {
  /** How many messages one recipient may get in `perMs`. */
  messages: number;
  perMs: number;
}

export interface StartQuietOptions {
  /** Messages per rolling 24 hours to a destination and recipient that are new. */
  perDay: number;
  /** A pair counts as new for this many days after its first message was sent. */
  days: number;
}

export interface DigestContent {
  body: string;
  subject: string | null;
  meta: JsonObject | null;
}

export interface OutboxRetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
}

export interface OutboxOptions {
  storage: OutboxStorage;
  /** Named dispatchers, for example `{ slack: slackDispatcher(...), email: resendDispatcher(...) }`. */
  destinations: Record<string, Dispatcher>;
  /** Destination names or dispatcher kinds that wait for a person's yes. Default `["email"]`. */
  requiresApproval?: string[];
  /**
   * Required when any configured destination requires approval. Called again for the same message if it throws, or
   * if the process stops while it runs, so make it safe to repeat.
   */
  approve?: (message: OutboxMessage) => Promise<ApprovalAnswer>;
  quietHours?: QuietHours[];
  /** Default 1 per 15 minutes per recipient (the earlier engine's pacingMs). `false` turns pacing and digests off. */
  pacing?: PacingOptions | false;
  /** Over-pace messages wait this long from the first one held, then go as one digest. */
  digestAfterMs?: number;
  /** A low daily budget for new destination and recipient pairs. `false` turns it off. */
  startQuiet?: StartQuietOptions | false;
  /** The app's own checks. Return the message (body and subject may change) or a `Refusal`. */
  beforeSend?: (message: OutboxMessage) => OutboxMessage | Refusal | Promise<OutboxMessage | Refusal>;
  /** How over-pace messages read as one. Default: bodies joined by a blank line. */
  formatDigest?: (messages: OutboxMessage[]) => DigestContent;
  retry?: OutboxRetryOptions;
  /** How long a dispatcher's claim on a message lasts before another may take it over. */
  leaseMs?: number;
  /** How long one dispatcher call may run. Must be under `leaseMs`, so no one else claims a row mid-send. */
  sendTimeoutMs?: number;
  /** When true, every call must name its tenant. */
  tenancy?: boolean;
  clock?: Clock;
  ids?: () => string;
  logger?: Logger;
}

export interface ResolvedOutboxOptions {
  storage: OutboxStorage;
  destinations: Map<string, Dispatcher>;
  requiresApproval: Set<string>;
  approve: ((message: OutboxMessage) => Promise<ApprovalAnswer>) | undefined;
  quietHours: QuietHours[];
  pacing: PacingOptions | false;
  digestAfterMs: number;
  startQuiet: StartQuietOptions | false;
  beforeSend: OutboxOptions["beforeSend"];
  formatDigest: (messages: OutboxMessage[]) => DigestContent;
  retry: Required<OutboxRetryOptions>;
  leaseMs: number;
  sendTimeoutMs: number;
  tenancy: boolean;
  clock: Clock;
  ids: () => string;
  logger: Logger;
}

const KNOWN = new Set([
  "storage",
  "destinations",
  "requiresApproval",
  "approve",
  "quietHours",
  "pacing",
  "digestAfterMs",
  "startQuiet",
  "beforeSend",
  "formatDigest",
  "retry",
  "leaseMs",
  "sendTimeoutMs",
  "tenancy",
  "clock",
  "ids",
  "logger",
]);

const STORAGE_METHODS = [
  "insert",
  "claim",
  "update",
  "mergeDigest",
  "sentTimes",
  "firstSentAt",
  "withRecipientLock",
  "list",
];

const silent: Logger = { info() {}, warn() {}, error() {} };
const isFn = (v: unknown) => typeof v === "function";
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const positiveInt = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v > 0;
const positive = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v > 0;
const nonNegative = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const hour = (v: unknown) => typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23;

export function defaultFormatDigest(messages: OutboxMessage[]): DigestContent {
  const first = messages[0];
  const subject = first?.subject ?? null;
  const metas = new Set(messages.map((m) => JSON.stringify(m.meta)));
  return {
    body: messages.map((m) => m.body).join("\n\n"),
    subject:
      subject !== null && messages.length > 1 ? `${subject} (and ${messages.length - 1} more)` : subject,
    meta: metas.size === 1 ? (first?.meta ?? null) : null,
  };
}

/** Checks every option and returns the full set, or throws one error naming every bad field. */
export function resolveOutboxOptions(input: OutboxOptions): ResolvedOutboxOptions {
  const o = (isObject(input) ? input : {}) as Record<string, unknown>;
  const bad: string[] = [];
  const check = (ok: boolean, field: string) => {
    if (!ok) bad.push(field);
  };

  const storage = o.storage;
  check(isObject(storage) && STORAGE_METHODS.every((m) => isFn(storage[m])), "storage");

  const destinations = new Map<string, Dispatcher>();
  if (!isObject(o.destinations) || Object.keys(o.destinations).length === 0) bad.push("destinations");
  else {
    for (const [name, d] of Object.entries(o.destinations)) {
      if (isObject(d) && typeof d.kind === "string" && d.kind !== "" && isFn(d.send))
        destinations.set(name, d as unknown as Dispatcher);
      else bad.push(`destinations.${name}`);
    }
  }

  const requiresApproval = o.requiresApproval ?? OUTBOX_DEFAULTS.requiresApproval;
  const approvalOk =
    Array.isArray(requiresApproval) && requiresApproval.every((v) => typeof v === "string" && v !== "");
  check(approvalOk, "requiresApproval");
  const needs = new Set<string>(approvalOk ? (requiresApproval as string[]) : []);
  const anyNeeds = [...destinations].some(([name, d]) => needs.has(name) || needs.has(d.kind));
  check(o.approve === undefined ? !anyNeeds : isFn(o.approve), "approve");

  const quietHours = o.quietHours ?? [];
  if (!Array.isArray(quietHours)) bad.push("quietHours");
  else {
    quietHours.forEach((q: unknown, i: number) => {
      const at = `quietHours[${i}]`;
      if (!isObject(q)) {
        bad.push(at);
        return;
      }
      check(isTimeZone(q.timeZone), `${at}.timeZone`);
      check(hour(q.start), `${at}.start`);
      check(hour(q.end) && q.end !== q.start, `${at}.end`);
      check(
        q.destination === undefined || (typeof q.destination === "string" && destinations.has(q.destination)),
        `${at}.destination`,
      );
      check(
        q.recipient === undefined || (typeof q.recipient === "string" && q.recipient !== ""),
        `${at}.recipient`,
      );
      for (const key of Object.keys(q)) {
        if (!["destination", "recipient", "timeZone", "start", "end"].includes(key)) bad.push(`${at}.${key}`);
      }
    });
  }

  // `toggle`: the option may be `false`, and an object must give every field.
  const sub = (name: string, fields: Record<string, (v: unknown) => boolean>, toggle: boolean) => {
    const value = o[name];
    if (value === undefined || (toggle && value === false)) return;
    if (!isObject(value)) {
      bad.push(name);
      return;
    }
    for (const [key, ok] of Object.entries(fields)) {
      if (value[key] === undefined ? toggle : !ok(value[key])) bad.push(`${name}.${key}`);
    }
    for (const key of Object.keys(value)) if (!(key in fields)) bad.push(`${name}.${key}`);
  };
  sub("pacing", { messages: positiveInt, perMs: positive }, true);
  sub("startQuiet", { perDay: positiveInt, days: positive }, true);
  sub("retry", { attempts: positiveInt, baseMs: nonNegative, maxMs: nonNegative }, false);
  check(o.digestAfterMs === undefined || nonNegative(o.digestAfterMs), "digestAfterMs");
  check(o.leaseMs === undefined || positiveInt(o.leaseMs), "leaseMs");
  const leaseMs = o.leaseMs === undefined ? OUTBOX_DEFAULTS.leaseMs : (o.leaseMs as number);
  check(
    o.sendTimeoutMs === undefined || (positiveInt(o.sendTimeoutMs) && (o.sendTimeoutMs as number) < leaseMs),
    "sendTimeoutMs",
  );
  check(o.tenancy === undefined || typeof o.tenancy === "boolean", "tenancy");
  for (const name of ["beforeSend", "formatDigest", "ids"])
    check(o[name] === undefined || isFn(o[name]), name);
  const clock = o.clock;
  check(clock === undefined || (isObject(clock) && isFn(clock.now) && isFn(clock.setTimer)), "clock");
  const logger = o.logger;
  check(
    logger === undefined ||
      (isObject(logger) && isFn(logger.info) && isFn(logger.warn) && isFn(logger.error)),
    "logger",
  );
  for (const key of Object.keys(o)) if (!KNOWN.has(key)) bad.push(key);

  if (bad.length > 0) {
    const fields = [...new Set(bad)];
    throw new OpenInboxError(
      "config_error",
      `open-inbox outbox options are invalid: ${fields.join(", ")}.`,
      fields,
    );
  }

  const retry = input.retry ?? {};
  return {
    storage: input.storage,
    destinations,
    requiresApproval: needs,
    approve: input.approve,
    quietHours: [...(input.quietHours ?? [])],
    pacing: input.pacing === false ? false : (input.pacing ?? { ...OUTBOX_DEFAULTS.pacing }),
    digestAfterMs: input.digestAfterMs ?? OUTBOX_DEFAULTS.digestAfterMs,
    startQuiet: input.startQuiet === false ? false : (input.startQuiet ?? { ...OUTBOX_DEFAULTS.startQuiet }),
    beforeSend: input.beforeSend,
    formatDigest: input.formatDigest ?? defaultFormatDigest,
    retry: {
      attempts: retry.attempts ?? DEFAULTS.retryAttempts,
      baseMs: retry.baseMs ?? DEFAULTS.retryBaseMs,
      maxMs: retry.maxMs ?? DEFAULTS.retryMaxMs,
    },
    leaseMs: input.leaseMs ?? OUTBOX_DEFAULTS.leaseMs,
    sendTimeoutMs:
      input.sendTimeoutMs ??
      Math.min(OUTBOX_DEFAULTS.sendTimeoutMs, Math.ceil((input.leaseMs ?? OUTBOX_DEFAULTS.leaseMs) / 2)),
    tenancy: input.tenancy ?? false,
    clock: input.clock ?? systemClock,
    ids: input.ids ?? (() => crypto.randomUUID()),
    logger: input.logger ?? silent,
  };
}
