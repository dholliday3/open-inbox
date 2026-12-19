import { randomBytes } from "node:crypto";
import pg from "pg";
import { afterAll } from "vitest";
import { migrate } from "../src/index.js";

/** Set by CI; locally, point it at a throwaway database. The Postgres tests skip without it. */
export const databaseUrl = process.env.OPEN_INBOX_TEST_DATABASE_URL;

/** The same database behind a transaction-mode pooler (PgBouncer in CI). The pooler tests skip without it. */
export const poolerUrl = process.env.OPEN_INBOX_TEST_POOLER_URL;

const pools: pg.Pool[] = [];
const schemas: string[] = [];

export function pool(max = 4, connectionString = databaseUrl): pg.Pool {
  const p = new pg.Pool({ connectionString, max });
  pools.push(p);
  return p;
}

/** A schema name no test has used; dropped when the file's tests finish. */
export function schemaName(): string {
  const schema = `oi_test_${randomBytes(5).toString("hex")}`;
  schemas.push(schema);
  return schema;
}

/** A fresh, migrated schema with a random name; dropped when the file's tests finish. */
export async function freshSchema(db: pg.Pool): Promise<string> {
  const schema = schemaName();
  await migrate(db, { schema });
  return schema;
}

afterAll(async () => {
  await Promise.all(pools.splice(0).map((p) => p.end()));
  if (databaseUrl && schemas.length > 0) {
    const admin = new pg.Pool({ connectionString: databaseUrl, max: 1 });
    for (const s of schemas.splice(0)) await admin.query(`drop schema if exists "${s}" cascade`);
    await admin.end();
  }
});
