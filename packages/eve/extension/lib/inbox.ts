import { type Inbox, OpenInboxError, openInbox, type SourcePack, type Storage } from "@dholliday3/open-inbox";
import { type Outbox, openOutbox } from "@dholliday3/open-inbox/outbox";
import { migrate, postgres, postgresOutbox } from "@dholliday3/open-inbox/pg";
import { github, linear, posthog, resendInbound, standardWebhooks } from "@dholliday3/open-inbox/sources";
import pg from "pg";
import extension from "../extension.js";
import type { InboxExtensionConfig } from "./config.js";
import { type MountState, mountedConfig, stateOf } from "./mount.js";
import { type EveRuntime, eveRuntime, INBOX_AUTH } from "./runtime.js";

export interface Ready {
  /** Null when no source has its secret set: routes answer 404. */
  inbox: Inbox | null;
  outbox: Outbox | undefined;
  runtime: EveRuntime;
}

/** unmeasured: one connection for a request, one for its drain, one for the sweep. Lease locks hold none. */
const POOL_MAX = 3;

/** unmeasured: long enough for a cold serverless database to wake, short of a function timeout. */
const CONNECT_TIMEOUT_MS = 5_000;

/** This mount's config. Read it through here: eve can run a file in a copy of the package the mount didn't configure. */
export function mountConfig(): InboxExtensionConfig {
  try {
    return extension.config as InboxExtensionConfig;
  } catch {
    // This copy of the package isn't the one the mount file configured.
    const mounted = mountedConfig();
    if (mounted) return mounted;
    throw new OpenInboxError(
      "config_error",
      "open-inbox isn't mounted: default-export inbox({ sources, destination }) from agent/extensions/inbox.ts.",
    );
  }
}

/**
 * Builds the inbox and outbox on first use, from the mount's config: never at load, so `eve build` needs no
 * secrets. A mistake in the config is kept and answered at once from then on; anything else (the database being
 * down) is tried again on the next request, on the same pool.
 */
export function ready(): Promise<Ready> {
  let c: InboxExtensionConfig;
  try {
    c = mountConfig();
  } catch (error) {
    return Promise.reject(error);
  }
  const state = stateOf(c);
  if (state.refused) return Promise.reject(state.refused);
  state.building ??= build(c, state).catch((error: unknown) => {
    state.building = undefined;
    if (error instanceof OpenInboxError && error.code === "config_error") state.refused = error;
    throw error;
  });
  return state.building;
}

/**
 * The outbox the mount file configured, built now if nothing has used it yet. For answering an approval from your own
 * channel: `(await mountedOutbox()).decide({ id, answer, by })`.
 */
export async function mountedOutbox(): Promise<Outbox> {
  const { outbox } = await ready();
  if (!outbox) throw new OpenInboxError("config_error", "The open-inbox mount has no outbox.", ["outbox"]);
  return outbox;
}

function pool(c: InboxExtensionConfig, state: MountState): pg.Pool {
  if (c.pool) return c.pool;
  if (state.pool) return state.pool;
  if (!c.databaseUrl) {
    throw new OpenInboxError("config_error", "open-inbox needs databaseUrl (or pool, or storage).", [
      "databaseUrl",
    ]);
  }
  // A database that can't be reached fails a request in seconds instead of hanging it (pg waits forever by default).
  const own = new pg.Pool({
    connectionString: c.databaseUrl,
    max: c.poolMax ?? POOL_MAX,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // An idle connection the server or a pooler closes must not take the process down.
  own.on("error", (error) =>
    c.logger?.warn("open-inbox lost an idle database connection", { error: error.name }),
  );
  state.pool = own;
  return own;
}

async function build(c: InboxExtensionConfig, state: MountState): Promise<Ready> {
  const sources = sourcesFrom(c.sources);
  const needsDb = (sources.length > 0 && !c.storage) || (c.outbox && !c.outbox.storage);
  const db = needsDb ? pool(c, state) : undefined;
  const schema = c.schema === undefined ? {} : { schema: c.schema };
  // allowNewer: after a rollback the schema can be ahead of this version, and migrations only add.
  if (db && c.migrate !== false) {
    const applied = await migrate(db, { ...schema, allowNewer: true });
    if (applied.length > 0) c.logger?.info("open-inbox migrated", { versions: applied.join(",") });
  }

  const runtime = eveRuntime({
    destination: c.destination,
    auth: c.auth ?? INBOX_AUTH,
    ...(c.format ? { format: c.format } : {}),
    ...(c.turnPolicy ? { turnPolicy: c.turnPolicy } : {}),
  });

  let outbox: Outbox | undefined;
  if (c.outbox) {
    const {
      storage: outboxStorage,
      toolDestinations: _d,
      allowUrgent: _u,
      tenant: _t,
      ...options
    } = c.outbox;
    outbox = openOutbox({
      logger: c.logger,
      ...options,
      storage: outboxStorage ?? postgresOutbox(db as pg.Pool, schema),
    });
  }

  let inbox: Inbox | null = null;
  if (sources.length === 0) {
    c.logger?.warn("open-inbox has no source with its secret set; its routes answer 404", {});
  } else {
    const storage: Storage = c.storage ?? postgres(db as pg.Pool, schema);
    inbox = openInbox({
      storage,
      sources,
      runtime,
      production: true,
      serverless: c.serverless ?? true,
      ...pick(c, [
        "rules",
        "defaultAction",
        "triage",
        "routeKey",
        "batch",
        "retry",
        "spend",
        "maxBodyBytes",
        "leases",
        "triageTimeoutMs",
        "enrichTimeoutMs",
        "deliveryTimeoutMs",
        "tenancy",
        "redact",
        "logger",
      ]),
    });
  }
  if (inbox || outbox) c.onReady?.({ inbox, outbox });
  return { inbox, outbox, runtime };
}

function sourcesFrom(s: InboxExtensionConfig["sources"]): SourcePack[] {
  const packs: SourcePack[] = [];
  if (s.linear?.secret) packs.push(linear({ ...s.linear, secret: s.linear.secret }));
  if (s.github?.secret) packs.push(github({ ...s.github, secret: s.github.secret }));
  if (s.resendInbound?.secret && s.resendInbound.apiKey) {
    packs.push(
      resendInbound({ ...s.resendInbound, secret: s.resendInbound.secret, apiKey: s.resendInbound.apiKey }),
    );
  }
  if (s.posthog?.secret) packs.push(posthog({ ...s.posthog, secret: s.posthog.secret }));
  for (const hook of s.standardWebhooks ?? []) {
    if (hook.secret) packs.push(standardWebhooks({ ...hook, secret: hook.secret }));
  }
  if (s.custom) packs.push(...s.custom());
  return packs;
}

function pick<T extends object, K extends keyof T>(from: T, keys: K[]): Partial<Pick<T, K>> {
  const out: Partial<Pick<T, K>> = {};
  for (const key of keys) if (from[key] !== undefined) out[key] = from[key];
  return out;
}
