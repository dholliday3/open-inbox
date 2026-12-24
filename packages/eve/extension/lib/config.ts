import type { Inbox, InboxOptions, Rule, SourcePack, Storage } from "@dholliday3/open-inbox";
import type { Outbox, OutboxOptions, OutboxStorage } from "@dholliday3/open-inbox/outbox";
import type {
  GitHubOptions,
  LinearOptions,
  PostHogOptions,
  ResendInboundOptions,
  StandardWebhooksOptions,
} from "@dholliday3/open-inbox/sources";
import type { Pool } from "pg";
import type { EveAuth, EveRuntimeOptions } from "./runtime.js";

/** A source's options, with its secret allowed to be unset: a source without one is left out. */
type MaybeSecret<T> = Omit<T, "secret" | "allowUnsigned"> & { secret?: string | undefined };

export interface InboxExtensionConfig {
  /** The agent's Postgres. Unset at build time is fine; it's read on the first request. */
  databaseUrl?: string | undefined;
  /** A pool you already have, instead of `databaseUrl`. */
  pool?: Pool | undefined;
  /** Connections in the pool open-inbox makes from `databaseUrl`. Default 3: a request, its drain and the sweep. */
  poolMax?: number | undefined;
  /** Storage other than Postgres, for tests. Skips `migrate`. */
  storage?: Storage | undefined;
  /** Default `open_inbox`. */
  schema?: string | undefined;
  /** Create or upgrade the tables on first use. Default true. Turn off if a deploy step runs `open-inbox migrate`. */
  migrate?: boolean | undefined;
  /** Where events come from. A source whose secret isn't set is left out, and its route answers 404. */
  sources: {
    linear?: MaybeSecret<LinearOptions> | undefined;
    github?: MaybeSecret<GitHubOptions> | undefined;
    resendInbound?:
      | (Omit<MaybeSecret<ResendInboundOptions>, "apiKey"> & { apiKey?: string | undefined })
      | undefined;
    posthog?: MaybeSecret<PostHogOptions> | undefined;
    standardWebhooks?: Array<MaybeSecret<StandardWebhooksOptions>> | undefined;
    /** Your own packs, built when first used. */
    custom?: (() => SourcePack[]) | undefined;
  };
  /** Where a route's first batch starts a conversation, for example a new thread in a Slack channel. */
  destination: EveRuntimeOptions["destination"];
  /**
   * Who inbox turns run as. Default `INBOX_AUTH`, a principal of its own (`open-inbox`), so your access code
   * decides what an event-started turn may do. Map it to a group with only the tools those turns need.
   */
  auth?: EveAuth | undefined;
  format?: EveRuntimeOptions["format"];
  turnPolicy?: EveRuntimeOptions["turnPolicy"];
  /** Rules in code; rules saved with `open-inbox rules set` run after these. */
  rules?: Rule[] | undefined;
  defaultAction?: InboxOptions["defaultAction"];
  triage?: InboxOptions["triage"];
  routeKey?: InboxOptions["routeKey"];
  batch?: InboxOptions["batch"];
  retry?: InboxOptions["retry"];
  spend?: InboxOptions["spend"];
  maxBodyBytes?: InboxOptions["maxBodyBytes"];
  leases?: InboxOptions["leases"];
  triageTimeoutMs?: InboxOptions["triageTimeoutMs"];
  enrichTimeoutMs?: InboxOptions["enrichTimeoutMs"];
  deliveryTimeoutMs?: InboxOptions["deliveryTimeoutMs"];
  tenancy?: InboxOptions["tenancy"];
  redact?: InboxOptions["redact"];
  logger?: InboxOptions["logger"];
  /**
   * Waits out settle windows inside the request instead of timers. Default true, which is right on Vercel
   * and harmless on a long-running host.
   */
  serverless?: boolean | undefined;
  /** An outbox, and the `send` tool the agent uses to reach it. */
  outbox?:
    | (Omit<OutboxOptions, "storage"> & {
        storage?: OutboxStorage | undefined;
        /** The destinations the tool may send to. Default: all of them. */
        toolDestinations?: string[] | undefined;
        allowUrgent?: boolean | undefined;
        /** With `tenancy`: the outbox tenant for a session. Required then, so one tenant can't use another's budgets. */
        tenant?: ((ctx: { sessionId: string }) => string) | undefined;
      })
    | undefined;
  /**
   * Called once the inbox or outbox is built, on this process's first request, sweep or send. `inbox` is null when no
   * source has its secret set. To answer an approval, use `mountedOutbox()`, which builds them if nothing has yet.
   */
  onReady?: ((built: { inbox: Inbox | null; outbox: Outbox | undefined }) => void) | undefined;
}

/** The Standard Schema shape eve's `defineExtension` takes. */
export interface Schema<T> {
  readonly "~standard": {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (
      value: unknown,
    ) => { readonly value: T; readonly issues?: undefined } | { readonly issues: ReadonlyArray<Issue> };
    readonly types?: { readonly input: T; readonly output: T } | undefined;
  };
}
export interface Issue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey>;
}

const KNOWN: Record<keyof InboxExtensionConfig, true> = {
  databaseUrl: true,
  pool: true,
  poolMax: true,
  storage: true,
  schema: true,
  migrate: true,
  sources: true,
  destination: true,
  auth: true,
  format: true,
  turnPolicy: true,
  rules: true,
  defaultAction: true,
  triage: true,
  routeKey: true,
  batch: true,
  retry: true,
  spend: true,
  maxBodyBytes: true,
  leases: true,
  triageTimeoutMs: true,
  enrichTimeoutMs: true,
  deliveryTimeoutMs: true,
  tenancy: true,
  redact: true,
  logger: true,
  serverless: true,
  outbox: true,
  onReady: true,
};

const FUNCTIONS = ["destination", "format", "turnPolicy", "triage", "routeKey", "redact", "onReady"] as const;

/**
 * Checks the mount's shape only. Secrets and URLs may be unset at build time, so `openInbox` checks the rest on
 * the first request, with its full messages.
 */
export const configSchema: Schema<InboxExtensionConfig> = {
  "~standard": {
    version: 1,
    vendor: "open-inbox",
    validate(value) {
      const issues: Issue[] = [];
      const fail = (path: string, message: string) => issues.push({ message, path: [path] });
      if (typeof value !== "object" || value === null) {
        return { issues: [{ message: "Pass inbox({ sources, destination, ... })." }] };
      }
      const v = value as Record<string, unknown>;
      for (const key of Object.keys(v)) {
        if (!Object.hasOwn(KNOWN, key)) fail(key, `Unknown option "${key}".`);
      }
      if (typeof v.destination !== "function") {
        fail("destination", "destination is required: (route, events) => ({ channel, target }).");
      }
      for (const key of FUNCTIONS) {
        if (v[key] !== undefined && typeof v[key] !== "function") fail(key, `${key} must be a function.`);
      }
      if (typeof v.sources !== "object" || v.sources === null) {
        fail(
          "sources",
          "sources is required, for example { linear: { secret: process.env.LINEAR_WEBHOOK_SECRET } }.",
        );
      } else {
        const known = new Set(["linear", "github", "resendInbound", "posthog", "standardWebhooks", "custom"]);
        for (const key of Object.keys(v.sources)) {
          if (!known.has(key)) fail("sources", `Unknown source "${key}". Use ${[...known].join(", ")}.`);
        }
      }
      for (const key of ["databaseUrl", "schema"] as const) {
        if (v[key] !== undefined && typeof v[key] !== "string") fail(key, `${key} must be a string.`);
      }
      if (v.poolMax !== undefined && (!Number.isInteger(v.poolMax) || (v.poolMax as number) < 1)) {
        fail("poolMax", "poolMax must be a whole number of 1 or more.");
      }
      if (v.outbox !== undefined) {
        const o = v.outbox as Record<string, unknown> | null;
        if (typeof o !== "object" || o === null) fail("outbox", "outbox must be an object.");
        else {
          const destinations = o.destinations as Record<string, unknown> | undefined;
          if (
            typeof destinations !== "object" ||
            destinations === null ||
            Object.keys(destinations).length === 0
          ) {
            fail(
              "outbox.destinations",
              "outbox.destinations names at least one dispatcher, e.g. { slack: slackDispatcher(...) }.",
            );
          }
          const tool = o.toolDestinations;
          if (
            tool !== undefined &&
            (!Array.isArray(tool) ||
              tool.length === 0 ||
              tool.some((d) => typeof d !== "string" || !destinations || !(d in destinations)))
          ) {
            fail(
              "outbox.toolDestinations",
              "outbox.toolDestinations lists at least one of outbox.destinations.",
            );
          }
          if (v.tenancy !== undefined && typeof o.tenant !== "function") {
            fail("outbox.tenant", "With tenancy, outbox.tenant is required: (ctx) => the session's tenant.");
          }
          if (o.tenant !== undefined && typeof o.tenant !== "function")
            fail("outbox.tenant", "outbox.tenant must be a function.");
        }
      }
      for (const key of ["migrate", "serverless"] as const) {
        if (v[key] !== undefined && typeof v[key] !== "boolean") fail(key, `${key} must be true or false.`);
      }
      return issues.length > 0 ? { issues } : { value: value as InboxExtensionConfig };
    },
  },
};
