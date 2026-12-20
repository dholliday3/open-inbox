// Assembles one harness app in a new directory outside any workspace and installs it from the packed
// tarballs, as a user would: `file:` dependencies on the three eve extensions, pnpm overrides for the
// packages inside them, and the eve release under test.
//   node harness/prepare.mjs --app prisma|drizzle --eve <version> --packs <dir> --to <dir>
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export function prepare({ app, eve, packs, to }) {
  const manifest = JSON.parse(readFileSync(join(packs, "packs.json"), "utf8"));
  const tarball = (name) => {
    if (!manifest[name]) throw new Error(`${name} isn't in ${packs}/packs.json. Run harness/pack.mjs first.`);
    return `file:${join(packs, manifest[name])}`;
  };
  rmSync(to, { recursive: true, force: true });
  mkdirSync(to, { recursive: true });
  cpSync(join(here, "agent"), join(to, "agent"), { recursive: true });
  cpSync(join(here, "apps", app), to, { recursive: true });
  cpSync(join(here, "scripts"), to, { recursive: true });

  const pkg = JSON.parse(readFileSync(join(to, "package.json"), "utf8"));
  pkg.scripts = { build: "eve build" };
  pkg.dependencies = {
    ...pkg.dependencies,
    "@dholliday3/open-inbox-eve": tarball("@dholliday3/open-inbox-eve"),
    "@dholliday3/open-memory-eve": tarball("@dholliday3/open-memory-eve"),
    "@dholliday3/open-connect-eve": tarball("@dholliday3/open-connect-eve"),
    eve,
  };
  // The libraries' CLIs, for `migrate` as a deploy step and for replaying an event.
  pkg.devDependencies = {
    ...pkg.devDependencies,
    "@dholliday3/open-inbox-cli": tarball("@dholliday3/open-inbox-cli"),
    "@dholliday3/open-memory-cli": tarball("@dholliday3/open-memory-cli"),
    "@dholliday3/open-connect-postgres": tarball("@dholliday3/open-connect-postgres"),
  };
  pkg.pnpm = {
    overrides: Object.fromEntries(
      Object.keys(manifest)
        .filter((name) => name.startsWith("@dholliday3/open-"))
        .map((name) => [name, tarball(name)]),
    ),
    onlyBuiltDependencies: ["@prisma/engines", "prisma", "esbuild"],
  };
  writeFileSync(join(to, "package.json"), `${JSON.stringify(pkg, null, 2)}\n`);

  execFileSync("pnpm", ["install", "--no-frozen-lockfile"], { cwd: to, stdio: "inherit" });
  const eves = readdirSync(join(to, "node_modules", ".pnpm")).filter((d) => /^eve@\d/.test(d));
  if (eves.length !== 1)
    throw new Error(`Expected one copy of eve, found ${eves.length}: ${eves.join(", ")}`);
  console.log(`ok: one copy of eve (${eves[0].split("_")[0]})`);
  return to;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const arg = (name) => {
    const i = process.argv.indexOf(`--${name}`);
    if (i < 0 || !process.argv[i + 1]) throw new Error(`Missing --${name}.`);
    return process.argv[i + 1];
  };
  prepare({ app: arg("app"), eve: arg("eve"), packs: resolve(arg("packs")), to: resolve(arg("to")) });
}
