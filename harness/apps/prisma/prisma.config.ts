import { defineConfig } from "prisma/config";

// The CLI (migrate, diff, status) uses a direct URL, as Prisma Migrate needs; the app uses DATABASE_URL.
// process.env rather than env(), so `prisma generate` runs with no database set.
export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  datasource: {
    url: process.env.DIRECT_DATABASE_URL ?? "",
    shadowDatabaseUrl: process.env.SHADOW_DATABASE_URL,
  },
});
