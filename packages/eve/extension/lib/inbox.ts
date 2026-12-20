import {
  type Inbox,
  OpenInboxError,
  openInbox,
  type SourcePack,
  type Storage,
} from "@dholliday3/open-inbox-core";
import { type Outbox, openOutbox } from "@dholliday3/open-inbox-outbox";
import { migrate, postgres, postgresOutbox } from "@dholliday3/open-inbox-postgres";
import { linear, posthog, resendInbound, standardWebhooks } from "@dholliday3/open-inbox-sources";
import pg from "pg";
import extension from "../extension.js";
import type { InboxExtensionConfig } from "./config.js";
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

let building: Promise<Ready> | undefined;
let refused: OpenInboxError | undefined;
let ownPool: pg.Pool | undefined;

const config = () => extension.config as InboxExtensionConfig;

/**
 * Builds the inbox and outbox on first use, from the mount's config: never at load, so `eve build` needs no
 * secrets. A mistake in the config is kept and answered at once from then on; anything else (the database being
 * down) is tried again on the next request, on the same pool.
 */
export function ready(): Promise<Ready> {
  if (refused) return Promise.reject(refused);
  building ??= build(config()).catch((error: unknown) => {
    building = undefined;
    if (error instanceof OpenInboxError && error.code === "config_error") refused = error;
    throw error;
  });
  return building;
}

function pool(c: InboxExtensionConfig): pg.Pool | undefined {
  if (c.pool) return c.pool;
  if (c.storage && (!c.outbox || c.outbox.storage)) return undefined;
  if (ownPool) return ownPool;
  if (!c.databaseUrl) {
    throw new OpenInboxError("config_error", "open-inbox needs databaseUrl (or pool, or storage).", [
      "databaseUrl",
    ]);
  }
  // A database that can't be reached fails a request in seconds instead of hanging it (pg waits forever by default).
  ownPool = new pg.Pool({
    connectionString: c.databaseUrl,
    max: c.poolMax ?? POOL_MAX,
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
  });
  // An idle connection the server or a pooler closes must not take the process down.
  ownPool.on("error", (error) =>
    c.logger?.warn("open-inbox lost an idle database connection", { error: error.name }),
  );
  return ownPool;
}

async function build(c: InboxExtensionConfig): Promise<Ready> {
  const sources = sourcesFrom(c.sources);
  const db = sources.length === 0 && !c.outbox ? undefined : pool(c);
  const schema = c.schema === undefined ? {} : { schema: c.schema };
  // allowNewer: after a rollback the schema can be ahead of this version, and migrations only add.
  if (db && c.migrate !== false && !(c.storage && c.outbox?.storage)) {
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
    const store = outboxStorage ?? (db ? postgresOutbox(db, schema) : undefined);
    if (!store)
      throw new OpenInboxError("config_error", "outbox needs a storage, or a database.", ["outbox"]);
    outbox = openOutbox({ ...options, storage: store });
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
        "tenancy",
        "redact",
        "logger",
      ]),
    });
  }
  if (inbox) c.onReady?.({ inbox, outbox });
  return { inbox, outbox, runtime };
}

function sourcesFrom(s: InboxExtensionConfig["sources"]): SourcePack[] {
  const packs: SourcePack[] = [];
  if (s.linear?.secret) packs.push(linear({ ...s.linear, secret: s.linear.secret }));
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
