# Harness: open-inbox, open-memory and open-connect in one self-hosted eve app

The harness installs the three libraries from packed tarballs, the way a user installs them from npm, into two small eve apps: one keeps its own tables with Prisma, the other with Drizzle. It builds each app with no secrets set and runs the built server (`node .output/server/index.mjs`, what `eve start` runs) against Postgres, once directly and once through PgBouncer in transaction mode. Every outside service is a fake and the model is eve's `mockModel`, so no provider and no model is called.

## What a run proves

For each app, eve release and connection:

1. **Migrations don't clash.** The app's migrations and each library's apply to one database, in both orders: the app first and the libraries on first use, then the libraries' CLIs (`open-inbox migrate`, `open-memory migrate`, `open-connect migrate`) first and the app after. Each library keeps its tables and its `schema_migrations` in its own schema; `public` holds only the app's tables.
2. **The ORM leaves the libraries' tables alone.** With everything migrated:
   - Prisma: `migrate status` is up to date, `migrate diff` from the database to `schema.prisma` and from the migrations to the database (the drift check `migrate dev` runs) both show no changes, `db pull` sees only the app's tables, and `migrate deploy` has nothing to apply.
   - Drizzle: `drizzle-kit generate` finds no changes, `check` passes, `push` finds no changes and asks nothing, `pull` sees only the app's tables, and `migrate` has nothing to apply.
   - Every library table, index, sequence and function is the same afterwards.
3. **`eve build` passes with no secrets set**, and the built server answers with none: the inbox route is off (404) and the connect route is unavailable (503).
4. **A signed Linear webhook becomes a turn.** A forged one gets 401. The signed one is delivered, and the scripted model calls the app's own `record` tool, which writes a row through the app's ORM.
5. **A memory write and read.** Ana saves a note (it lands in Postgres and is pushed to the fake Quarry), recalls it, and Ben doesn't see it.
6. **A connector connects and its tool runs.** The scripted model finds the tracker's tool with `eve__search`, as a real one does, and calls it by the name found: `connect__tracker__getMe` up to eve 1.25, `tracker__getMe` from 1.26. Ana's first call to the tracker connection pauses the turn with an open-connect sign-in link. The harness follows it through open-connect's Continue page and the fake provider's OAuth (PKCE, state cookie), lands on eve's callback, and the turn resumes: the tool calls the fake provider's API with Ana's token.
7. **The sweep and the schedules run.** A built server has no route that fires a schedule (eve's dispatch route exists only under `eve dev`), so the harness starts the server once more with its clock moved to five seconds before 06:00 UTC, the one minute in which every schedule here fires, and the server's own cron runner fires them: `memory__push`, `memory__changes`, `memory__lint`, `memory__cards` (a proposal card Slack refused earlier reaches Ben) and `inbox__sweep` (an event replayed with `open-inbox replay` is delivered again). The servers before it run with `EVE_SCHEDULES_DISABLED=1`, so nothing fires early.

It also checks that the app has exactly one copy of eve installed.

## The ORM settings

The libraries keep their tables in `open_inbox`, `open_memory` and `open_connect`. The apps keep theirs in `public`.

- **Prisma** (`apps/prisma`): no `schemas` list in the datasource, so Prisma manages only the URL's schema (`public`). If the app uses several schemas, list only the app's own. Listing a library's schema makes `migrate diff` plan a `DROP TABLE` for each of its tables, and `migrate dev` says it must reset that schema and `public`. The CLI uses a direct URL (`prisma.config.ts`); the app uses the pooled one through `@prisma/adapter-pg`.
- **Drizzle** (`apps/drizzle`): `schemaFilter: ["public"]` in `drizzle.config.ts`. It's drizzle-kit's default, written out so nobody widens it. With a library's schema in the filter, `push` asks to delete that schema and its tables.
- **Never point a library at `public`, and never give two libraries one schema.** Both ORMs would then see the library's tables, and the three libraries all keep their history in a table called `schema_migrations`.

## Run it locally

Needs Node 24, pnpm 10, Postgres 16, and PgBouncer for the pooled run.

```sh
export PATH=/opt/node24/bin:$PATH   # wherever Node 24 is

# 1. Build and pack the three repos into one directory (open-memory and open-connect checked out beside this repo).
node harness/pack.mjs --build --out /tmp/packs . ../open-memory ../open-connect

# 2. One leg. It makes its own databases on that server and drops them after.
node harness/run.mjs --app prisma --eve 1.0.0 --packs /tmp/packs --open-connect ../open-connect \
  --database-url postgres://postgres:postgres@localhost:5432/postgres

# 3. The same through PgBouncer in transaction mode. It must route any database name, for example:
#    [databases]
#    * = host=127.0.0.1 port=5432 user=postgres password=postgres
node harness/run.mjs --app drizzle --eve 1.20.0 --packs /tmp/packs --open-connect ../open-connect \
  --database-url postgres://postgres:postgres@localhost:5432/postgres \
  --pooler-url postgres://postgres:postgres@127.0.0.1:6433/postgres
```

`--work <dir>` keeps the assembled app somewhere you choose. Inside it, `node check.mjs` and `node orm.mjs <app>` rerun those steps alone; set `HARNESS_DEBUG=1` to print every stream fact.

## How it is put together

| Path | What it is |
|---|---|
| `pack.mjs` | `pnpm pack` for every publishable package of each repo, so `workspace:` ranges become versions. Writes `packs.json` |
| `prepare.mjs` | Copies one app to a new directory, depends on the extensions by `file:` tarball with pnpm overrides for the packages inside them, sets the eve version, installs |
| `run.mjs` | One leg: prepare, build with no secrets, make the databases, then the steps above |
| `agent/` | The agent both apps share: the three mount files, the memory file, a scripted model and the app's `record` tool |
| `apps/prisma`, `apps/drizzle` | Each app's ORM schema, migrations and `agent/lib/db.ts` |
| `scripts/` | Copied into the app: `check.mjs` (the built server), `orm.mjs` (the ORM tools), `fakes.mjs`, `clock.mjs` |

The fakes are the ones the repos already use: Linear webhooks signed like open-inbox's check signs them, the fake Slack and Quarry from open-memory's check, and open-connect's `testing/fake-provider` for OAuth and the API.

In CI (`.github/workflows/harness.yml`) the libraries are built with their own dev pin of eve (1.0.0) and only the app's eve changes, across 1.0.0, 1.20.0 and the newest release. eve refuses an extension built with a newer eve than the agent's, so this is the case users have.

## What it doesn't prove

- **Real providers and a real model.** Linear, Slack, Quarry and the tracker are fakes; the model is scripted.
- **Schedules on their real cadence.** The cron runner fires them at a moved clock; the server's clock is ahead of Postgres's during that run. The cron strings themselves are what eve built.
- **Vercel.** These are self-hosted builds only: no `waitUntil` freezing, no Vercel Schedules, no many-instance pooling.
- **Prisma Migrate through PgBouncer.** Prisma's CLI always uses the direct URL, as Prisma requires; only the app's queries go through the pooler. drizzle-kit migrates through the pooler in the pooled run.
- **A separate database role per library.** Everything connects as one role. open-connect's docs recommend its own role; that isn't covered here.
- **Slack's button presses, outbox sends, real crashes and load.** Each repo's own tests cover those.
