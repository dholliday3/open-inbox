import { type Inbox, OpenInboxError, openInbox, type SourcePack } from "@open-inbox/core";
import { type Outbox, openOutbox } from "@open-inbox/outbox";
import { migrate, postgres, postgresOutbox } from "@open-inbox/postgres";
import { linear, posthog, resendInbound, standardWebhooks } from "@open-inbox/sources";
import pg from "pg";
import extension from "../extension.js";
import type { InboxExtensionConfig } from "./config.js";
import { type EveRuntime, eveRuntime, INBOX_AUTH } from "./runtime.js";

export interface Ready {
  inbox: Inbox;
  outbox: Outbox | undefined;
  runtime: EveRuntime;
}

/** unmeasured: one connection for a request, one for its drain, one for the sweep. Lease locks hold none. */
const POOL_MAX = 3;

let building: Promise<Ready | null> | undefined;

/**
 * Builds the inbox on first use, from the mount's config: never at load, so `eve build` needs no secrets.
 * Null when no source has its secret set yet: routes answer 404 and the sweep does nothing.
 */
export function ready(): Promise<Ready | null> {
  building ??= build(extension.config as InboxExtensionConfig).catch((error: unknown) => {
    building = undefined;
    throw error;
  });
  return building;
}

async function build(config: InboxExtensionConfig): Promise<Ready | null> {
  const sources = sourcesFrom(config.sources);
  if (sources.length === 0) {
    config.logger?.warn("open-inbox has no source with its secret set; its routes answer 404", {});
    return null;
  }
  let pool = config.pool;
  if (!config.storage && !pool) {
    if (!config.databaseUrl) {
      throw new OpenInboxError("config_error", "open-inbox needs databaseUrl (or pool, or storage).", [
        "databaseUrl",
      ]);
    }
    pool = new pg.Pool({ connectionString: config.databaseUrl, max: config.poolMax ?? POOL_MAX });
  }
  const schema = config.schema === undefined ? {} : { schema: config.schema };
  if (pool && !config.storage && config.migrate !== false) await migrate(pool, schema);
  const storage = config.storage ?? postgres(pool as pg.Pool, schema);

  const runtime = eveRuntime({
    destination: config.destination,
    auth: config.auth ?? INBOX_AUTH,
    ...(config.format ? { format: config.format } : {}),
    ...(config.turnPolicy ? { turnPolicy: config.turnPolicy } : {}),
  });
  const inbox = openInbox({
    storage,
    sources,
    runtime,
    production: true,
    serverless: config.serverless ?? true,
    ...pick(config, [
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

  let outbox: Outbox | undefined;
  if (config.outbox) {
    const { storage: outboxStorage, toolDestinations: _d, allowUrgent: _u, ...options } = config.outbox;
    const store = outboxStorage ?? (pool ? postgresOutbox(pool, schema) : undefined);
    if (!store)
      throw new OpenInboxError("config_error", "outbox needs a storage, or a database.", ["outbox"]);
    outbox = openOutbox({ ...options, storage: store });
  }
  config.onReady?.({ inbox, outbox });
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
