// One harness leg: an app (Prisma or Drizzle) on one eve release, against Postgres directly or through a
// transaction-mode PgBouncer. Assembles the app from the packed tarballs, builds it with no secrets, then
// proves the libraries and the ORM share one database.
//   node harness/run.mjs --app prisma|drizzle --eve <version> --packs <dir> --open-connect <checkout>
//     --database-url <direct admin URL> [--pooler-url <PgBouncer URL>] [--work <dir>]
// The URLs name any database; each leg makes its own databases on the same servers and drops them after.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { prepare } from "./prepare.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`Missing --${name}.`);
};
const app = arg("app");
if (app !== "prisma" && app !== "drizzle") throw new Error("--app is prisma or drizzle.");
const eve = arg("eve");
const admin = arg("database-url");
const pooler = arg("pooler-url", "");
const id = randomBytes(3).toString("hex");
const dir = resolve(arg("work", join(tmpdir(), `harness-${app}-${eve}-${id}`)));
const openConnect = resolve(arg("open-connect"));

const withDb = (url, name) => {
  const u = new URL(url);
  u.pathname = `/${name}`;
  return u.toString();
};
const sh = (cmd, args, env = {}) =>
  execFileSync(cmd, args, { cwd: dir, stdio: "inherit", env: { ...process.env, ...env } });
const step = (what) => console.log(`\n== ${what}`);

step(`${app} app on eve ${eve}, ${pooler ? "through PgBouncer" : "direct"}`);
prepare({ app, eve, packs: resolve(arg("packs")), to: dir });

// Secrets a CI runner or a developer might have set never reach the build.
const bare = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !/DATABASE_URL|SECRET|TOKEN|KEY/.test(k)),
);
if (app === "prisma")
  execFileSync("pnpm", ["exec", "prisma", "generate"], { cwd: dir, stdio: "inherit", env: bare });
execFileSync("pnpm", ["run", "build"], { cwd: dir, stdio: "inherit", env: bare });
console.log("ok: eve build with no secrets set");

const pg = createRequire(join(dir, "package.json"))("pg");
const names = {
  main: `hx_${app}_${id}`,
  shadow: `hx_${app}_${id}_shadow`,
  first: `hx_${app}_${id}_libs_first`,
};
const server = new pg.Client({ connectionString: admin });
await server.connect();
for (const name of Object.values(names)) await server.query(`create database ${name}`);
try {
  const direct = withDb(admin, names.main);
  const runtime = pooler ? withDb(pooler, names.main) : direct;
  // Prisma Migrate needs a direct connection (Prisma's docs); drizzle-kit migrates through the pooler too.
  const migrateUrl = app === "prisma" || !pooler ? direct : runtime;
  const env = {
    DATABASE_URL: runtime,
    DIRECT_DATABASE_URL: direct,
    SHADOW_DATABASE_URL: withDb(admin, names.shadow),
    OPEN_CONNECT_DIR: openConnect,
  };

  step("1. The app's migrations first, then the libraries' on first use");
  sh(
    "node",
    [
      "-e",
      `import("./orm.mjs").then((m) => m.migrateApp(${JSON.stringify(app)}, ${JSON.stringify(migrateUrl)}))`,
    ],
    env,
  );
  step("2-7. The built server: webhook, memory, connector, sweep and schedules");
  sh("node", ["check.mjs"], env);
  step("The ORM's tools leave the libraries' tables alone");
  sh("node", ["orm.mjs", app], env);

  step("The other order: the libraries' CLIs first, then the app's migrations");
  const first = withDb(pooler || admin, names.first);
  const firstDirect = withDb(admin, names.first);
  sh("pnpm", ["exec", "open-inbox", "migrate"], { DATABASE_URL: first });
  sh("pnpm", ["exec", "open-memory", "migrate"], { DATABASE_URL: first });
  sh("pnpm", ["exec", "open-connect", "migrate", "--database-url", first]);
  sh("node", [
    "-e",
    `import("./orm.mjs").then((m) => m.migrateApp(${JSON.stringify(app)}, ${JSON.stringify(app === "prisma" || !pooler ? firstDirect : first)}))`,
  ]);
  sh("node", ["orm.mjs", app], { ...env, DIRECT_DATABASE_URL: firstDirect });
  console.log(`\nok: ${app} on eve ${eve}, ${pooler ? "PgBouncer" : "direct"}`);
} finally {
  for (const name of Object.values(names)) {
    await server.query(`select pg_terminate_backend(pid) from pg_stat_activity where datname = $1`, [name]);
    await server.query(`drop database if exists ${name}`);
  }
  await server.end();
}
