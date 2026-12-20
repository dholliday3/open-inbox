import type { Storage } from "@dholliday3/open-inbox-core";
import { describe } from "vitest";
import { storageConformance } from "../../../testing/conformance/src/index.js";
import { postgres } from "../src/index.js";
import { databaseUrl, freshSchema, pool } from "./helpers.js";

describe.skipIf(!databaseUrl)("postgres", () => {
  const db = databaseUrl ? pool() : undefined;
  const schemaOf = new WeakMap<Storage, string>();
  storageConformance(
    "postgres",
    async () => {
      const schema = await freshSchema(db as NonNullable<typeof db>);
      const storage = postgres(db as NonNullable<typeof db>, { schema });
      schemaOf.set(storage, schema);
      return storage;
    },
    // Another process: its own pool over the same schema.
    { reopen: (s) => postgres(pool(), { schema: schemaOf.get(s) as string }) },
  );
});
