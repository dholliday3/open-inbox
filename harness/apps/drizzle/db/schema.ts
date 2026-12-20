import { index, integer, pgTable, serial, text, timestamp } from "drizzle-orm/pg-core";

// The app's own tables, in public. The libraries keep theirs in open_inbox, open_memory and open_connect.
export const customers = pgTable("customers", {
  id: serial("id").primaryKey(),
  email: text("email").notNull().unique(),
  name: text("name").notNull(),
});

export const turnRecords = pgTable(
  "turn_records",
  {
    id: serial("id").primaryKey(),
    kind: text("kind").notNull(),
    ref: text("ref").notNull(),
    customerId: integer("customer_id").references(() => customers.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [index("turn_records_kind_idx").on(t.kind)],
);
