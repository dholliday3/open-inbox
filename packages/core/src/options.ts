import { DEFAULTS } from "./defaults.js";
import { OpenInboxError, Refusal } from "./errors.js";
import type { Clock, Logger, RuntimeAdapter, SourcePack, Storage, Triage } from "./interfaces.js";
import { type Rule, type RuleAction, ruleProblems } from "./rules.js";
import type { InboxEvent } from "./types.js";

export interface BatchOptions {
  /** Wait this long after the last event on a route before delivering. */
  settleMs?: number;
  /** Deliver even if events keep arriving. */
  maxWaitMs?: number;
  /** Deliver at once when this many are pending; a bigger backlog is split. */
  maxEvents?: number;
}

export interface RetryOptions {
  attempts?: number;
  baseMs?: number;
  maxMs?: number;
}

export interface SpendOptions {
  turnsPerRoutePerHour?: number;
  turnsPerSourcePerHour?: number;
}

export interface TenancyOptions {
  /** Which tenant a request belongs to. Undefined refuses the request. */
  from(request: Request): string | undefined | Promise<string | undefined>;
}

export interface InboxOptions {
  storage: Storage;
  sources: SourcePack[];
  runtime: RuntimeAdapter;
  /** Required. When true, unsigned source packs are refused. */
  production: boolean;
  rules?: Rule[];
  defaultAction?: RuleAction;
  triage?: Triage;
  routeKey?: (event: InboxEvent) => string | undefined;
  batch?: BatchOptions;
  retry?: RetryOptions;
  spend?: SpendOptions;
  tenancy?: TenancyOptions;
  /** Runs before storage; for removing fields you never want kept. */
  redact?: (event: InboxEvent) => InboxEvent;
  maxBodyBytes?: number;
  /** How long a classify claim lasts before the sweep may take it over. */
  leases?: { classifyMs?: number };
  triageTimeoutMs?: number;
  enrichTimeoutMs?: number;
  /** A delivery that takes longer is treated as failed and retried with the same batch id. */
  deliveryTimeoutMs?: number;
  clock?: Clock;
  ids?: () => string;
  logger?: Logger;
  /**
   * Classify and drain in the same process after `handle` acknowledges, with timers for batches that are
   * settling. Default true. With false, only `process`, `drain` and `sweep` do work.
   */
  autoDrain?: boolean;
  /**
   * For hosts that freeze a function once it responds, such as Vercel. `handle` hands its background work to
   * the request's `waitUntil` and waits out the settle window there, instead of arming a timer that would
   * never fire. A route still settling past `batch.maxWaitMs + batch.settleMs` is left to `sweep`. Default false.
   */
  serverless?: boolean;
}

export interface ResolvedOptions {
  storage: Storage;
  sources: Map<string, SourcePack>;
  runtime: RuntimeAdapter;
  production: boolean;
  rules: Rule[];
  defaultAction: RuleAction;
  triage: Triage | undefined;
  routeKey: ((event: InboxEvent) => string | undefined) | undefined;
  batch: Required<BatchOptions>;
  retry: Required<RetryOptions>;
  spend: SpendOptions;
  tenancy: TenancyOptions | undefined;
  redact: ((event: InboxEvent) => InboxEvent) | undefined;
  maxBodyBytes: number;
  leases: { classifyMs: number };
  classifyBatch: number;
  triageTimeoutMs: number;
  enrichTimeoutMs: number;
  deliveryTimeoutMs: number;
  clock: Clock;
  ids: () => string;
  logger: Logger;
  autoDrain: boolean;
  serverless: boolean;
}

export const systemClock: Clock = {
  now: () => new Date(),
  setTimer(fn, ms) {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return () => clearTimeout(timer);
  },
};

const KNOWN = new Set([
  "storage",
  "sources",
  "runtime",
  "production",
  "rules",
  "defaultAction",
  "triage",
  "routeKey",
  "batch",
  "retry",
  "spend",
  "tenancy",
  "redact",
  "maxBodyBytes",
  "leases",
  "triageTimeoutMs",
  "enrichTimeoutMs",
  "deliveryTimeoutMs",
  "clock",
  "ids",
  "logger",
  "autoDrain",
  "serverless",
]);

const silent: Logger = { info() {}, warn() {}, error() {} };

function isFn(value: unknown): boolean {
  return typeof value === "function";
}

function positiveInt(value: unknown): boolean {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function nonNegative(value: unknown): boolean {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Checks every option and returns the full set, or throws one error naming every bad field. */
export function resolveOptions(input: InboxOptions): ResolvedOptions {
  const o = (input ?? {}) as unknown as Record<string, unknown>;
  const bad: string[] = [];
  const check = (ok: boolean, field: string) => {
    if (!ok) bad.push(field);
  };

  const storage = o.storage as Record<string, unknown> | undefined;
  check(typeof storage === "object" && storage !== null && isFn(storage.insertEvent), "storage");
  const runtime = o.runtime as Record<string, unknown> | undefined;
  check(typeof runtime === "object" && runtime !== null && isFn(runtime.deliver), "runtime");
  check(typeof o.production === "boolean", "production");

  const sources = new Map<string, SourcePack>();
  if (!Array.isArray(o.sources) || o.sources.length === 0) {
    bad.push("sources");
  } else {
    o.sources.forEach((pack: unknown, i: number) => {
      const p = pack as Record<string, unknown> | null;
      if (typeof p !== "object" || p === null || typeof p.name !== "string" || p.name === "") {
        bad.push(`sources[${i}]`);
        return;
      }
      if (
        !isFn(p.verify) ||
        !isFn(p.parse) ||
        typeof p.signed !== "boolean" ||
        (p.routeKey !== undefined && !isFn(p.routeKey)) ||
        (p.enrich !== undefined && !isFn(p.enrich))
      ) {
        bad.push(`sources[${i}]`);
      } else if (sources.has(p.name)) bad.push(`sources[${i}].name`);
      else sources.set(p.name, pack as SourcePack);
    });
  }

  const rules = o.rules ?? [];
  if (!Array.isArray(rules)) bad.push("rules");
  else {
    const names = new Set<string>();
    rules.forEach((rule: unknown, i: number) => {
      bad.push(...ruleProblems(rule, i));
      const name = (rule as { name?: unknown } | null)?.name;
      if (typeof name === "string") {
        if (names.has(name)) bad.push(`rules[${i}].name`);
        names.add(name);
      }
    });
  }

  const defaultAction = o.defaultAction ?? "keep";
  check(["deliver", "keep", "drop"].includes(defaultAction as string), "defaultAction");
  check(o.triage === undefined || isFn(o.triage), "triage");
  check(o.routeKey === undefined || isFn(o.routeKey), "routeKey");
  check(o.redact === undefined || isFn(o.redact), "redact");
  check(o.ids === undefined || isFn(o.ids), "ids");
  check(o.autoDrain === undefined || typeof o.autoDrain === "boolean", "autoDrain");
  check(o.serverless === undefined || typeof o.serverless === "boolean", "serverless");
  const tenancy = o.tenancy as Record<string, unknown> | undefined;
  check(
    tenancy === undefined || (typeof tenancy === "object" && tenancy !== null && isFn(tenancy.from)),
    "tenancy",
  );
  const clock = o.clock as Record<string, unknown> | undefined;
  check(
    clock === undefined || (typeof clock === "object" && isFn(clock?.now) && isFn(clock?.setTimer)),
    "clock",
  );
  const logger = o.logger as Record<string, unknown> | undefined;
  check(
    logger === undefined ||
      (typeof logger === "object" && isFn(logger?.info) && isFn(logger?.warn) && isFn(logger?.error)),
    "logger",
  );

  const sub = (name: string, fields: Record<string, (v: unknown) => boolean>): Record<string, unknown> => {
    const value = o[name];
    if (value === undefined) return {};
    if (typeof value !== "object" || value === null) {
      bad.push(name);
      return {};
    }
    const v = value as Record<string, unknown>;
    for (const [key, ok] of Object.entries(fields)) {
      if (v[key] !== undefined && !ok(v[key])) bad.push(`${name}.${key}`);
    }
    for (const key of Object.keys(v)) if (!(key in fields)) bad.push(`${name}.${key}`);
    return v;
  };
  const batch = sub("batch", { settleMs: nonNegative, maxWaitMs: nonNegative, maxEvents: positiveInt });
  const retry = sub("retry", { attempts: positiveInt, baseMs: nonNegative, maxMs: nonNegative });
  const spend = sub("spend", { turnsPerRoutePerHour: positiveInt, turnsPerSourcePerHour: positiveInt });
  const leases = sub("leases", { classifyMs: positiveInt });
  check(o.maxBodyBytes === undefined || positiveInt(o.maxBodyBytes), "maxBodyBytes");
  check(o.triageTimeoutMs === undefined || positiveInt(o.triageTimeoutMs), "triageTimeoutMs");
  check(o.enrichTimeoutMs === undefined || positiveInt(o.enrichTimeoutMs), "enrichTimeoutMs");
  check(o.deliveryTimeoutMs === undefined || positiveInt(o.deliveryTimeoutMs), "deliveryTimeoutMs");
  for (const key of Object.keys(o)) if (!KNOWN.has(key)) bad.push(key);
  const classifyMs = (o.leases as { classifyMs?: unknown } | undefined)?.classifyMs;
  const leaseMs = typeof classifyMs === "number" ? classifyMs : DEFAULTS.classifyLeaseMs;
  const hooksMs =
    ((o.triageTimeoutMs as number | undefined) ?? DEFAULTS.triageTimeoutMs) +
    ((o.enrichTimeoutMs as number | undefined) ?? DEFAULTS.enrichTimeoutMs);
  if (hooksMs >= leaseMs) bad.push("leases.classifyMs");

  const settleMs = (batch.settleMs as number | undefined) ?? DEFAULTS.settleMs;
  const maxWaitMs = (batch.maxWaitMs as number | undefined) ?? Math.max(DEFAULTS.maxWaitMs, settleMs);
  if (batch.maxWaitMs !== undefined && nonNegative(batch.maxWaitMs) && maxWaitMs < settleMs)
    bad.push("batch.maxWaitMs");

  const unsigned = [...sources.entries()].filter(([, pack]) => !pack.signed);
  if (o.production === true && bad.length > 0) {
    for (const [name] of unsigned) bad.push(`sources[${name}].signed`);
  }
  if (bad.length > 0) {
    const fields = [...new Set(bad)];
    throw new OpenInboxError("config_error", `open-inbox options are invalid: ${fields.join(", ")}.`, fields);
  }

  if (o.production === true) {
    if (unsigned.length > 0) {
      throw new Refusal(
        "unsigned_in_production",
        `Source ${unsigned.map(([name]) => name).join(", ")} allows unsigned requests, which production refuses. Give it its signing secret.`,
      );
    }
  }

  return {
    storage: input.storage,
    sources,
    runtime: input.runtime,
    production: input.production,
    rules: [...(input.rules ?? [])],
    defaultAction: defaultAction as RuleAction,
    triage: input.triage,
    routeKey: input.routeKey,
    batch: { settleMs, maxWaitMs, maxEvents: (batch.maxEvents as number | undefined) ?? DEFAULTS.maxEvents },
    retry: {
      attempts: (retry.attempts as number | undefined) ?? DEFAULTS.retryAttempts,
      baseMs: (retry.baseMs as number | undefined) ?? DEFAULTS.retryBaseMs,
      maxMs: (retry.maxMs as number | undefined) ?? DEFAULTS.retryMaxMs,
    },
    spend: { ...(spend as SpendOptions) },
    tenancy: input.tenancy,
    redact: input.redact,
    maxBodyBytes: input.maxBodyBytes ?? DEFAULTS.maxBodyBytes,
    leases: {
      classifyMs: (leases.classifyMs as number | undefined) ?? DEFAULTS.classifyLeaseMs,
    },
    classifyBatch: DEFAULTS.classifyBatch,
    triageTimeoutMs: input.triageTimeoutMs ?? DEFAULTS.triageTimeoutMs,
    enrichTimeoutMs: input.enrichTimeoutMs ?? DEFAULTS.enrichTimeoutMs,
    deliveryTimeoutMs: input.deliveryTimeoutMs ?? DEFAULTS.deliveryTimeoutMs,
    clock: input.clock ?? systemClock,
    ids: input.ids ?? (() => crypto.randomUUID()),
    logger: input.logger ?? silent,
    autoDrain: input.autoDrain ?? true,
    serverless: input.serverless ?? false,
  };
}
