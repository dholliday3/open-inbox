import { drizzle } from "drizzle-orm/node-postgres";
import pg from "pg";
import { turnRecords } from "../../db/schema.ts";

let db: ReturnType<typeof drizzle> | undefined;

/** The app's own write, through Drizzle. */
export async function record(kind: string, ref: string): Promise<number> {
  if (!db) {
    const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 2 });
    pool.on("error", () => {});
    db = drizzle(pool);
  }
  const [row] = await db.insert(turnRecords).values({ kind, ref }).returning({ id: turnRecords.id });
  return row!.id;
}
