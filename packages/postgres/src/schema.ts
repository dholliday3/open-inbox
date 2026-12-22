import { OpenInboxError } from "@dholliday3/open-inbox-core";
import type { Pool, PoolClient } from "pg";
import { transaction } from "./transaction.js";

/** A schema name open-inbox accepts: lowercase letters, digits and underscores. */
const SCHEMA_NAME = /^[a-z_][a-z0-9_]{0,62}$/;

/** Schemas other software owns. `migrate` revokes PUBLIC's access to its schema, so it must never use one. */
const RESERVED = /^(public|information_schema|pg_.*)$/;

export const DEFAULT_SCHEMA = "open_inbox";

/** Returns the schema name if it's safe to put in SQL, else throws a `config_error` naming `schema`. */
export function checkSchemaName(schema: unknown): string {
  if (typeof schema !== "string" || !SCHEMA_NAME.test(schema)) {
    throw new OpenInboxError(
      "config_error",
      `schema must be lowercase letters, digits and underscores, at most 63 (got ${JSON.stringify(schema)}).`,
      ["schema"],
    );
  }
  if (RESERVED.test(schema)) {
    throw new OpenInboxError(
      "config_error",
      `schema "${schema}" belongs to Postgres or other apps; give open-inbox a schema of its own.`,
      ["schema"],
    );
  }
  return schema;
}

export const quote = (schema: string) => `"${schema}"`;

const EVENT_STATUSES =
  "'received', 'classifying', 'dropped', 'kept', 'ignored', 'stale', 'pending', 'delivering', 'delivered', 'failed', 'dead'";

const OUTBOX_STATUSES =
  "'queued', 'waiting_approval', 'held', 'sending', 'sent', 'failed', 'refused', 'declined', 'merged', 'dead'";

/** Each migration runs once, in order, inside one transaction. `$s` is the quoted schema name. */
export const migrations: ReadonlyArray<{ version: number; name: string; sql: string }> = [
  {
    version: 1,
    name: "ledger",
    sql: `
      create table $s.events (
        seq bigint generated always as identity,
        id text not null,
        tenant text not null,
        source text not null,
        source_event_id text not null,
        type text not null,
        subject text,
        actor jsonb,
        trust text not null check (trust in ('internal', 'untrusted')),
        urgency text not null check (urgency in ('normal', 'high')),
        occurred_at timestamptz not null,
        received_at timestamptz not null,
        payload jsonb not null,
        route_key text,
        subject_version text,
        status text not null check (status in (${EVENT_STATUSES})),
        reason text,
        rule text,
        batch_id text,
        duplicates integer not null default 0,
        attempts integer not null default 0,
        not_before timestamptz,
        primary key (tenant, id),
        unique (tenant, source, source_event_id)
      );
      create index events_unclassified on $s.events (occurred_at, received_at, seq)
        where status in ('received', 'classifying');
      create index events_pending on $s.events (tenant, route_key, occurred_at, received_at, seq)
        where status = 'pending';
      create index events_by_time on $s.events (tenant, occurred_at, received_at, seq);

      create table $s.batches (
        seq bigint generated always as identity,
        id text not null,
        tenant text not null,
        route_key text not null,
        event_ids text[] not null,
        sources text[] not null,
        urgency text not null check (urgency in ('normal', 'high')),
        status text not null check (status in ('delivering', 'delivered', 'failed', 'dead')),
        attempts integer not null,
        created_at timestamptz not null,
        next_attempt_at timestamptz,
        delivered_at timestamptz,
        error text,
        session_id text,
        primary key (tenant, id)
      );
      create unique index batches_open on $s.batches (tenant, route_key)
        where status in ('delivering', 'failed');
      create index batches_by_route on $s.batches (tenant, route_key, created_at);
      create index batches_by_time on $s.batches (tenant, created_at);

      create table $s.routes (
        tenant text not null,
        route_key text not null,
        destination jsonb,
        session_id text,
        last_delivered_at timestamptz,
        paused boolean not null default false,
        primary key (tenant, route_key)
      );

      create table $s.subject_versions (
        tenant text not null,
        source text not null,
        subject text not null,
        version text not null,
        primary key (tenant, source, subject)
      );
    `,
  },
  {
    version: 2,
    name: "outbox",
    sql: `
      create table $s.outbox (
        seq bigint generated always as identity,
        id text not null,
        tenant text not null,
        destination text not null,
        recipient text not null,
        kind text not null check (kind in ('message', 'digest')),
        subject text,
        body text not null,
        meta jsonb,
        urgency text not null check (urgency in ('normal', 'high')),
        status text not null check (status in (${OUTBOX_STATUSES})),
        reason text,
        error text,
        approval text not null check (approval in ('unchecked', 'not_required', 'pending', 'yes', 'no')),
        decided_by text,
        not_before timestamptz,
        attempts integer not null default 0,
        idempotency_key text not null,
        input_hash text not null,
        provider_message_id text,
        sent_at timestamptz,
        created_at timestamptz not null,
        paced boolean not null default false,
        digest_id text,
        member_ids text[] not null default '{}',
        duplicates integer not null default 0,
        claim_token text,
        lease_until timestamptz,
        primary key (tenant, id),
        unique (tenant, idempotency_key)
      );
      create index outbox_claimable on $s.outbox (created_at, seq)
        where status in ('queued', 'held', 'failed', 'sending');
      create index outbox_sent on $s.outbox (tenant, destination, recipient, sent_at)
        where status = 'sent';
      create index outbox_by_recipient on $s.outbox (tenant, destination, recipient, created_at, seq);
      create index outbox_by_time on $s.outbox (tenant, created_at, seq);

      create table $s.outbox_locks (
        tenant text not null,
        destination text not null,
        recipient text not null,
        holder text not null,
        lease_until timestamptz not null,
        primary key (tenant, destination, recipient)
      );
    `,
  },
  {
    version: 3,
    name: "route lock leases",
    sql: `
      create table $s.route_locks (
        tenant text not null,
        route_key text not null,
        holder text not null,
        lease_until timestamptz not null,
        primary key (tenant, route_key)
      );
    `,
  },
  {
    version: 4,
    name: "stored rules",
    sql: `
      create table $s.rules (
        tenant text not null,
        name text not null,
        position integer not null,
        rule jsonb not null,
        updated_at timestamptz not null default now(),
        primary key (tenant, name)
      );
    `,
  },
  {
    version: 5,
    name: "claim an approval whose ask crashed",
    sql: `
      drop index $s.outbox_claimable;
      create index outbox_claimable on $s.outbox (created_at, seq)
        where status in ('queued', 'held', 'failed', 'sending')
          or (status = 'waiting_approval' and claim_token is not null);
    `,
  },
];

/**
 * Creates or upgrades open-inbox's tables in `schema` (default `open_inbox`). Safe to run again, and from
 * several processes at once: they queue on an advisory lock. Returns the versions it applied. The role needs CREATE
 * on the database only when the schema doesn't exist yet, and CREATE on the schema only when a migration is due.
 */
export async function migrate(
  pool: Pool,
  options: {
    schema?: string;
    /**
     * Return without changes when the schema is newer than this version knows, instead of throwing. For a rolled-back
     * deploy: migrations only add tables and columns, so an older version runs on a newer schema.
     */
    allowNewer?: boolean;
  } = {},
): Promise<number[]> {
  const schema = checkSchemaName(options.schema ?? DEFAULT_SCHEMA);
  const s = quote(schema);
  return transaction(pool, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [
      `open-inbox:migrate:${schema}`,
    ]);
    const { rows } = await client.query<{ present: boolean; tables: string; ours: string }>(
      `select exists (select 1 from pg_namespace where nspname = $1) as present,
              (select count(*) from pg_tables where schemaname = $1) as tables,
              (select count(*) from pg_tables where schemaname = $1 and tablename = 'schema_migrations') as ours`,
      [schema],
    );
    const found = rows[0] as { present: boolean; tables: string; ours: string };
    if (Number(found.tables) > 0 && Number(found.ours) === 0) {
      throw new OpenInboxError(
        "config_error",
        `schema "${schema}" already has tables open-inbox didn't make; give open-inbox a schema of its own.`,
        ["schema"],
      );
    }
    // `if not exists` still needs the right to create, so a role without it only gets this far on a first run.
    if (!found.present) await createSchema(client, schema);
    if (Number(found.ours) === 0) {
      await client.query(`revoke all on schema ${s} from public`);
      await client.query(
        `create table ${s}.schema_migrations (version integer primary key, name text not null, applied_at timestamptz not null default now())`,
      );
    }
    const done = new Set(
      (await client.query<{ version: number }>(`select version from ${s}.schema_migrations`)).rows.map(
        (r) => r.version,
      ),
    );
    const newest = Math.max(0, ...done);
    const known = Math.max(...migrations.map((m) => m.version));
    if (newest > known) {
      if (options.allowNewer) return [];
      throw new OpenInboxError(
        "storage_error",
        `schema "${schema}" is at version ${newest}, newer than this open-inbox knows (${known}); upgrade open-inbox.`,
      );
    }
    const applied: number[] = [];
    for (const m of migrations) {
      if (done.has(m.version)) continue;
      await client.query(m.sql.replaceAll("$s", s));
      await client.query(`insert into ${s}.schema_migrations (version, name) values ($1, $2)`, [
        m.version,
        m.name,
      ]);
      applied.push(m.version);
    }
    return applied;
  });
}

async function createSchema(client: PoolClient, schema: string): Promise<void> {
  try {
    await client.query(`create schema ${quote(schema)}`);
  } catch (error) {
    if ((error as { code?: unknown }).code !== "42501") throw error;
    throw new OpenInboxError(
      "config_error",
      `schema "${schema}" doesn't exist and this role can't create it. Create it for the role (create schema ${schema} authorization <role>), or grant the role CREATE on the database.`,
      ["schema"],
    );
  }
}
