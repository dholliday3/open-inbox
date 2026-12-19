// The ORM's own tools, run after the libraries have made their tables: none of them may plan a change to a
// library's schema, and the libraries' objects must be the same afterwards.
//   node orm.mjs prisma|drizzle      Env: DIRECT_DATABASE_URL (Prisma also SHADOW_DATABASE_URL), MIGRATE_URL
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { expect } from "./expect.mjs";

export const LIBRARY_SCHEMAS = ["open_inbox", "open_memory", "open_connect"];

/** Runs a CLI; resolves with its exit code and output. stdin is closed, so a prompt fails instead of waiting. */
function cli(args, env = {}, timeoutMs = 120_000) {
  const r = spawnSync("pnpm", ["exec", ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
  });
  return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
}

/** Every table, view, function, sequence and index outside the system schemas, by schema. */
export async function layout(url) {
  const db = new pg.Client({ connectionString: url });
  await db.connect();
  try {
    const { rows } = await db.query(`
      select n.nspname as schema, c.relname as name, c.relkind::text as kind
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
       where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname not like 'pg_toast%'
      union all
      select n.nspname, p.proname || '()', 'f' from pg_proc p join pg_namespace n on n.oid = p.pronamespace
       where n.nspname not in ('pg_catalog', 'information_schema')
      order by 1, 2`);
    return rows;
  } finally {
    await db.end();
  }
}

const describe = (rows, schema) =>
  rows
    .filter((r) => r.schema === schema)
    .map((r) => `${r.kind}:${r.name}`)
    .join(",");

/** Each library in its own schema with its own migration history; the app's tables only in public. */
export function checkLayout(rows, app) {
  for (const schema of LIBRARY_SCHEMAS) {
    expect(
      `${schema} has its own migration history`,
      rows.some((r) => r.schema === schema && r.name === "schema_migrations"),
      true,
    );
  }
  const publicTables = rows
    .filter((r) => r.schema === "public" && r.kind === "r")
    .map((r) => r.name)
    .sort();
  const wanted =
    app === "prisma" ? ["_prisma_migrations", "customers", "turn_records"] : ["customers", "turn_records"];
  expect("public holds only the app's tables", publicTables.join(","), wanted.join(","));
  if (app === "drizzle") {
    expect(
      "drizzle keeps its history in its own schema",
      describe(rows, "drizzle").includes("r:__drizzle_migrations"),
      true,
    );
  }
  const unknown = [...new Set(rows.map((r) => r.schema))].filter(
    (s) => !["public", "drizzle", ...LIBRARY_SCHEMAS].includes(s),
  );
  expect("no other schemas", unknown.join(","), "");
}

export function migrateApp(app, url) {
  const r =
    app === "prisma"
      ? cli(["prisma", "migrate", "deploy"], { DIRECT_DATABASE_URL: url })
      : cli(["drizzle-kit", "migrate"], { DIRECT_DATABASE_URL: url });
  if (r.code !== 0) throw new Error(`the app's migrations failed:\n${r.out}`);
  console.log(`ok: ${app} migrations apply`);
}

export async function ormChecks(app) {
  const url = process.env.DIRECT_DATABASE_URL;
  const before = await layout(url);
  const libraries = (rows) => LIBRARY_SCHEMAS.map((s) => describe(rows, s)).join("|");
  checkLayout(before, app);

  if (app === "prisma") {
    const status = cli(["prisma", "migrate", "status"]);
    expect(
      "prisma migrate status",
      status.code === 0 && /Database schema is up to date/.test(status.out),
      true,
    );
    const fromDb = cli([
      "prisma",
      "migrate",
      "diff",
      "--from-config-datasource",
      "--to-schema",
      "prisma/schema.prisma",
      "--exit-code",
    ]);
    expect("prisma migrate diff, database → schema.prisma: no changes", fromDb.code, 0);
    const drift = cli([
      "prisma",
      "migrate",
      "diff",
      "--from-migrations",
      "prisma/migrations",
      "--to-config-datasource",
      "--exit-code",
    ]);
    expect(
      "prisma migrate diff, migrations → database (the drift `migrate dev` checks): no changes",
      drift.code,
      0,
    );
    const pulled = cli(["prisma", "db", "pull", "--print"]);
    expect(
      "prisma db pull sees only the app's tables",
      pulled.code === 0 && !/open_(inbox|memory|connect)|schema_migrations/.test(pulled.out),
      true,
    );
    const again = cli(["prisma", "migrate", "deploy"]);
    expect(
      "prisma migrate deploy again: nothing to apply",
      again.code === 0 && /No pending migrations/.test(again.out),
      true,
    );
  } else {
    const generate = cli(["drizzle-kit", "generate"]);
    expect(
      "drizzle-kit generate: no changes",
      generate.code === 0 && /No schema changes/.test(generate.out),
      true,
    );
    const check = cli(["drizzle-kit", "check"]);
    expect("drizzle-kit check", check.code, 0);
    const push = cli(["drizzle-kit", "push", "--verbose"], {}, 90_000);
    expect(
      "drizzle-kit push: no changes and no prompt",
      push.code === 0 && /No changes detected/.test(push.out),
      true,
    );
    const out = mkdtempSync(join(tmpdir(), "drizzle-pull-"));
    const pull = cli(["drizzle-kit", "pull", "--dialect", "postgresql", "--url", url, "--out", out]);
    const pulled = readdirSync(out)
      .filter((f) => f.endsWith(".ts"))
      .map((f) => readFileSync(join(out, f), "utf8"))
      .join("\n");
    expect(
      "drizzle-kit pull sees only the app's tables",
      pull.code === 0 &&
        /turn_records/.test(pulled) &&
        !/open_(inbox|memory|connect)|schema_migrations/.test(pulled),
      true,
    );
    migrateApp(app, url);
  }

  const after = await layout(url);
  expect("the libraries' objects are unchanged", libraries(after), libraries(before));
}

if (process.argv[1] === new URL(import.meta.url).pathname) await ormChecks(process.argv[2]);
