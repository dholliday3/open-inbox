import { randomUUID } from "node:crypto";
import { type LockResult, OpenInboxError } from "@dholliday3/open-inbox-core";
import type { Pool } from "pg";

/** unmeasured: how long a lock outlives a process that dies holding it. */
const DEFAULT_LEASE_MS = 30_000;

/**
 * Locks as leased rows in `table`, one per key. They're timed by the database's clock, renewed every third of the
 * lease while held, and hold no connection, so they work behind a transaction-mode pooler and lapse if their process
 * dies. The returned function runs `fn` holding the key's lock, or answers `acquired: false` at once if it's taken.
 */
export function leaseLock(
  pool: Pool,
  table: string,
  keyColumns: string[],
  lockLeaseMs: number = DEFAULT_LEASE_MS,
): <T>(key: string[], fn: () => Promise<T>) => Promise<LockResult<T>> {
  if (!Number.isInteger(lockLeaseMs) || lockLeaseMs < 100) {
    throw new OpenInboxError("config_error", "lockLeaseMs must be a whole number of ms, at least 100.", [
      "lockLeaseMs",
    ]);
  }
  const columns = [...keyColumns, "holder"];
  const params = columns.map((_, i) => `$${i + 1}`);
  const until = `now() + $${columns.length + 1} * interval '1 millisecond'`;
  const mine = columns.map((column, i) => `${column} = ${params[i]}`).join(" and ");
  const take = `insert into ${table} as l (${columns.join(", ")}, lease_until)
    values (${params.join(", ")}, ${until})
    on conflict (${keyColumns.join(", ")}) do update
      set holder = excluded.holder, lease_until = excluded.lease_until
      where l.lease_until <= now()`;
  const renew = `update ${table} set lease_until = ${until} where ${mine}`;
  const free = `delete from ${table} where ${mine}`;

  return async (key, fn) => {
    const held = [...key, randomUUID()];
    const { rowCount } = await pool.query(take, [...held, lockLeaseMs]);
    if (rowCount !== 1) return { acquired: false };
    const timer = setInterval(
      () => {
        pool.query(renew, [...held, lockLeaseMs]).catch(() => {});
      },
      Math.floor(lockLeaseMs / 3),
    );
    timer.unref();
    try {
      return { acquired: true, value: await fn() };
    } finally {
      clearInterval(timer);
      await pool.query(free, held).catch(() => {});
    }
  };
}
