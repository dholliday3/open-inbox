import type { OutboxStorage } from "@dholliday3/open-inbox-outbox";
import { describe } from "vitest";
import { outboxStorageConformance } from "../../../testing/conformance/src/index.js";
import { postgresOutbox } from "../src/index.js";
import { databaseUrl, freshSchema, pool } from "./helpers.js";

describe.skipIf(!databaseUrl)("postgres outbox", () => {
  const db = databaseUrl ? pool() : undefined;
  const schemaOf = new WeakMap<OutboxStorage, string>();
  outboxStorageConformance(
    "postgres",
    async () => {
      const schema = await freshSchema(db as NonNullable<typeof db>);
      const storage = postgresOutbox(db as NonNullable<typeof db>, { schema, lockLeaseMs: 300 });
      schemaOf.set(storage, schema);
      return storage;
    },
    { reopen: (s) => postgresOutbox(pool(), { schema: schemaOf.get(s) as string, lockLeaseMs: 300 }) },
  );
});
