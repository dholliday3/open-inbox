import type { JsonObject, Urgency } from "@open-inbox/core";
import type {
  Approval,
  OutboxExpectation,
  OutboxLockResult,
  OutboxMessage,
  OutboxPatch,
  OutboxStatus,
  OutboxStorage,
} from "@open-inbox/outbox";
import type { Pool, PoolClient } from "pg";
import { checkSchemaName, DEFAULT_SCHEMA, quote } from "./schema.js";

export interface PostgresOutboxOptions {
  /** The schema `migrate` made. Default `open_inbox`. */
  schema?: string;
}

interface OutboxRow {
  id: string;
  tenant: string;
  destination: string;
  recipient: string;
  kind: "message" | "digest";
  subject: string | null;
  body: string;
  meta: JsonObject | null;
  urgency: Urgency;
  status: OutboxStatus;
  reason: string | null;
  error: string | null;
  approval: Approval;
  decided_by: string | null;
  not_before: Date | null;
  attempts: number;
  idempotency_key: string;
  input_hash: string;
  provider_message_id: string | null;
  sent_at: Date | null;
  created_at: Date;
  paced: boolean;
  digest_id: string | null;
  member_ids: string[];
  duplicates: number;
  claim_token: string | null;
  lease_until: Date | null;
}

const FIELDS: ReadonlyArray<[keyof OutboxMessage, keyof OutboxRow]> = [
  ["id", "id"],
  ["tenant", "tenant"],
  ["destination", "destination"],
  ["recipient", "recipient"],
  ["kind", "kind"],
  ["subject", "subject"],
  ["body", "body"],
  ["meta", "meta"],
  ["urgency", "urgency"],
  ["status", "status"],
  ["reason", "reason"],
  ["error", "error"],
  ["approval", "approval"],
  ["decidedBy", "decided_by"],
  ["notBefore", "not_before"],
  ["attempts", "attempts"],
  ["idempotencyKey", "idempotency_key"],
  ["inputHash", "input_hash"],
  ["providerMessageId", "provider_message_id"],
  ["sentAt", "sent_at"],
  ["createdAt", "created_at"],
  ["paced", "paced"],
  ["digestId", "digest_id"],
  ["memberIds", "member_ids"],
  ["duplicates", "duplicates"],
  ["claimToken", "claim_token"],
  ["leaseUntil", "lease_until"],
];
const COLUMN = new Map<string, string>(FIELDS.map(([field, column]) => [field, column]));
const COLUMNS = FIELDS.map(([, column]) => column).join(", ");
const ORDER = "order by created_at, seq";

const value = (field: string, v: unknown) =>
  field === "meta" ? (v === null || v === undefined ? null : JSON.stringify(v)) : v;

function toMessage(row: OutboxRow): OutboxMessage {
  const m: Record<string, unknown> = {};
  for (const [field, column] of FIELDS) m[field] = row[column];
  return m as unknown as OutboxMessage;
}

/** `where` clauses for an expectation, numbered from `$${from}`. */
function expectation(expect: OutboxExpectation, from: number): { sql: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  if (expect.claimToken !== undefined) {
    if (expect.claimToken === null) parts.push("claim_token is null");
    else {
      values.push(expect.claimToken);
      parts.push(`claim_token = $${from + values.length - 1}`);
    }
  }
  if (expect.status !== undefined) {
    values.push(expect.status);
    parts.push(`status = $${from + values.length - 1}`);
  }
  if (expect.attempts !== undefined) {
    values.push(expect.attempts);
    parts.push(`attempts = $${from + values.length - 1}`);
  }
  return { sql: parts.map((p) => ` and ${p}`).join(""), values };
}

/**
 * Outbox storage in Postgres, in the `outbox` table that `migrate` makes. Row changes are guarded by their
 * `where` clause, claims use `for update skip locked`, and a recipient lock is a session advisory lock, so
 * it goes with the connection if the process dies. Each lock holds one pooled connection while it sends.
 */
export function postgresOutbox(pool: Pool, options: PostgresOutboxOptions = {}): OutboxStorage {
  const schema = checkSchemaName(options.schema ?? DEFAULT_SCHEMA);
  const t = `${quote(schema)}.outbox`;

  async function tx<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
      await client.query("begin");
      const result = await work(client);
      await client.query("commit");
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  }

  const insertSql = (onConflict: string) =>
    `insert into ${t} as o (${COLUMNS})
     values (${FIELDS.map(([f], i) => `$${i + 1}${f === "meta" ? "::jsonb" : f === "memberIds" ? "::text[]" : ""}`).join(", ")})
     ${onConflict}`;
  const insertValues = (m: OutboxMessage) => FIELDS.map(([field]) => value(field, m[field]));

  return {
    async insert(message) {
      const { rows } = await pool.query<OutboxRow & { inserted: boolean }>(
        `${insertSql("on conflict (tenant, idempotency_key) do update set duplicates = o.duplicates + 1")}
         returning ${COLUMNS}, (xmax = 0) as inserted`,
        insertValues(message),
      );
      const row = rows[0] as OutboxRow & { inserted: boolean };
      return { inserted: row.inserted, message: toMessage(row) };
    },

    async claim({ now, leaseUntil, token, limit, tenant, ids }) {
      // By id it waits for a row another update holds, so `decide`'s dispatch doesn't skip its own message.
      const { rows } = await pool.query<OutboxRow & { seq: string }>(
        `with picked as (
           select tenant, id from ${t}
           where (lease_until is null or lease_until <= $1)
             and (status = 'sending'
                  or (status in ('queued', 'held', 'failed') and (not_before is null or not_before <= $1)))
             and ($4::text is null or tenant = $4)
             and ($5::text[] is null or id = any($5::text[]))
           ${ORDER}
           limit $3
           for update ${ids ? "" : "skip locked"}
         )
         update ${t} o set claim_token = $2, lease_until = $6
         from picked where o.tenant = picked.tenant and o.id = picked.id
         returning ${FIELDS.map(([, c]) => `o.${c}`).join(", ")}, o.seq`,
        [now, token, limit, tenant ?? null, ids ?? null, leaseUntil],
      );
      return rows
        .sort((a, b) => a.created_at.getTime() - b.created_at.getTime() || Number(a.seq) - Number(b.seq))
        .map(toMessage);
    },

    async update(tenant, id, expect, patch: OutboxPatch) {
      const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
      if (entries.length === 0) {
        const where = expectation(expect, 3);
        const { rowCount } = await pool.query(
          `select 1 from ${t} where tenant = $1 and id = $2${where.sql}`,
          [tenant, id, ...where.values],
        );
        return (rowCount ?? 0) > 0;
      }
      const sets = entries.map(([field], i) => {
        const column = COLUMN.get(field);
        if (!column || field === "id" || field === "tenant") throw new Error(`Unknown outbox field ${field}`);
        return `${column} = $${i + 3}${field === "meta" ? "::jsonb" : ""}`;
      });
      const where = expectation(expect, entries.length + 3);
      const { rowCount } = await pool.query(
        `update ${t} set ${sets.join(", ")} where tenant = $1 and id = $2${where.sql}`,
        [tenant, id, ...entries.map(([field, v]) => value(field, v)), ...where.values],
      );
      return (rowCount ?? 0) > 0;
    },

    async mergeDigest(digest, memberIds, token) {
      return tx(async (client) => {
        const held = await client.query(
          `select id from ${t} where tenant = $1 and id = any($2::text[]) and claim_token = $3 for update`,
          [digest.tenant, memberIds, token],
        );
        if (held.rowCount !== new Set(memberIds).size) return false;
        const inserted = await client.query(
          `${insertSql("on conflict (tenant, idempotency_key) do nothing")} returning id`,
          insertValues(digest),
        );
        if (inserted.rowCount === 0) return false;
        await client.query(
          `update ${t} set status = 'merged', reason = 'digest', digest_id = $3, not_before = null,
             claim_token = null, lease_until = null
           where tenant = $1 and id = any($2::text[])`,
          [digest.tenant, memberIds, digest.id],
        );
        return true;
      });
    },

    async sentTimes(tenant, destination, recipient, since) {
      const { rows } = await pool.query<{ sent_at: Date }>(
        `select sent_at from ${t}
         where tenant = $1 and destination = $2 and recipient = $3 and status = 'sent' and sent_at >= $4
         order by sent_at`,
        [tenant, destination, recipient, since],
      );
      return rows.map((r) => r.sent_at);
    },

    async firstSentAt(tenant, destination, recipient) {
      const { rows } = await pool.query<{ first: Date | null }>(
        `select min(sent_at) as first from ${t}
         where tenant = $1 and destination = $2 and recipient = $3 and status = 'sent'`,
        [tenant, destination, recipient],
      );
      return rows[0]?.first ?? null;
    },

    async withRecipientLock<T>(
      tenant: string,
      destination: string,
      recipient: string,
      fn: () => Promise<T>,
    ): Promise<OutboxLockResult<T>> {
      const key = JSON.stringify(["open-inbox:outbox", schema, tenant, destination, recipient]);
      const client = await pool.connect();
      let lost: Error | undefined;
      const onError = (error: Error) => {
        lost = error;
      };
      client.on("error", onError);
      let locked = false;
      try {
        const { rows } = await client.query<{ ok: boolean }>(
          "select pg_try_advisory_lock(hashtextextended($1, 0)) as ok",
          [key],
        );
        locked = rows[0]?.ok === true;
        if (!locked) return { acquired: false };
        return { acquired: true, value: await fn() };
      } finally {
        if (locked && !lost) {
          await client
            .query("select pg_advisory_unlock(hashtextextended($1, 0))", [key])
            .catch((error: Error) => {
              lost = error;
            });
        }
        client.off("error", onError);
        client.release(lost ?? false);
      }
    },

    async list(query) {
      const values: unknown[] = [query.tenant];
      const where = ["tenant = $1"];
      if (query.ids !== undefined) {
        values.push(query.ids);
        where.push(`id = any($${values.length}::text[])`);
      }
      if (query.destination !== undefined) {
        values.push(query.destination);
        where.push(`destination = $${values.length}`);
      }
      if (query.recipient !== undefined) {
        values.push(query.recipient);
        where.push(`recipient = $${values.length}`);
      }
      if (query.status !== undefined) {
        values.push(query.status);
        where.push(`status = any($${values.length}::text[])`);
      }
      let limit = "";
      if (query.limit !== undefined) {
        values.push(query.limit);
        limit = ` limit $${values.length}`;
      }
      const { rows } = await pool.query<OutboxRow>(
        `select ${COLUMNS} from ${t} where ${where.join(" and ")} ${ORDER}${limit}`,
        values,
      );
      return rows.map(toMessage);
    },
  };
}
