// Packs the publishable packages of each repo into one directory, as `pnpm publish` would ship them:
// `pnpm pack` rewrites workspace: ranges to versions. Writes packs.json (package name → tarball file).
//   node harness/pack.mjs --out <dir> [--build] <repo dir>...
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const outAt = args.indexOf("--out");
if (outAt < 0 || !args[outAt + 1])
  throw new Error("Usage: node harness/pack.mjs --out <dir> [--build] <repo dir>...");
const out = resolve(args[outAt + 1]);
const build = args.includes("--build");
const repos = args.filter((a, i) => a !== "--build" && i !== outAt && i !== outAt + 1).map((r) => resolve(r));
if (repos.length === 0) throw new Error("Name at least one repo directory.");

mkdirSync(out, { recursive: true });
const run = (cwd, cmd, ...rest) =>
  execFileSync(cmd, rest, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
const packs = existsSync(join(out, "packs.json"))
  ? JSON.parse(readFileSync(join(out, "packs.json"), "utf8"))
  : {};

for (const repo of repos) {
  if (build) {
    run(repo, "pnpm", "install", "--frozen-lockfile");
    run(repo, "pnpm", "build");
  }
  for (const dir of readdirSync(join(repo, "packages"))) {
    const at = join(repo, "packages", dir);
    if (!existsSync(join(at, "package.json"))) continue;
    const pkg = JSON.parse(readFileSync(join(at, "package.json"), "utf8"));
    if (pkg.private) continue;
    const printed = run(at, "pnpm", "pack", "--json", "--pack-destination", out);
    const file = JSON.parse(printed.slice(printed.indexOf("{"))).filename;
    packs[pkg.name] = file.split("/").pop();
    console.log(`packed ${pkg.name}`);
  }
}
writeFileSync(join(out, "packs.json"), `${JSON.stringify(packs, null, 2)}\n`);
