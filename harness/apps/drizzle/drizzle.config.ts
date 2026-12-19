import { defineConfig } from "drizzle-kit";

export default defineConfig({
  dialect: "postgresql",
  schema: "./db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url: process.env.DIRECT_DATABASE_URL ?? "" },
  // Only the app's schema. The libraries' schemas (open_inbox, open_memory, open_connect) stay out of
  // push, pull and introspection. "public" is drizzle-kit's default; it's set here so nobody widens it by accident.
  schemaFilter: ["public"],
});
