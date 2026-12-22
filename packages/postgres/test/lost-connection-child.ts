// Runs one storage transaction in its own process, for postgres.test.ts to cut its connection while it waits on a
// table lock: node --conditions=open-inbox-source <this> <url> <schema> <operation>
import { registerHooks } from "node:module";

registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      if (!specifier.startsWith(".") || !specifier.endsWith(".js")) throw error;
      return nextResolve(`${specifier.slice(0, -3)}.ts`, context);
    }
  },
});

const [url, schema, operation] = process.argv.slice(2) as [string, string, string];
const { default: pg } = await import("pg");
const { migrate, postgres, postgresOutbox } = await import("../src/index.js");

const pool = new pg.Pool({ connectionString: url, max: 1, application_name: `${schema}-${operation}` });
pool.on("error", () => {});
const storage = postgres(pool, { schema });
const operations: Record<string, () => Promise<unknown>> = {
  migrate: () => migrate(pool, { schema }),
  createBatch: () => storage.createBatch({ tenant: "a", eventIds: [] } as never),
  withSpendLock: () => storage.withSpendLock("a", () => storage.pendingEvents("a", "r")),
  mergeDigest: () => postgresOutbox(pool, { schema }).mergeDigest({ tenant: "a" } as never, ["m"], "t"),
};
const outcome = await operations[operation]?.().then(
  () => "resolved",
  () => "rejected",
);
const { rows } = await pool.query("select 1 as one");
process.stdout.write(`${outcome}, then ${rows[0].one}`);
await pool.end();
