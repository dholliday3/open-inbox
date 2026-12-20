#!/usr/bin/env node
// Packs every published package and fails if one would need a private workspace package to install or import:
// in its dependencies, or in an import anywhere in its files. It also fails if an import of its own _internal copy
// names a file the tarball lacks. Run after the build.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const read = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const globs = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8")
  .split("\n")
  .map((l) => l.match(/^\s*-\s*["']?([^"'#]+?)\/\*["']?\s*$/)?.[1])
  .filter(Boolean);
const all = [];
for (const base of globs) {
  const dir = join(root, base);
  if (!existsSync(dir)) continue;
  for (const entry of readdirSync(dir)) {
    if (existsSync(join(dir, entry, "package.json"))) all.push(join(dir, entry));
  }
}
const privateNames = new Set(
  all
    .map(read)
    .filter((p) => p.private)
    .map((p) => p.name),
);
const published = all.filter((dir) => !read(dir).private);

const problems = [];
for (const dir of published) {
  const out = mkdtempSync(join(tmpdir(), "check-pack-"));
  execFileSync("pnpm", ["pack", "--pack-destination", out], { cwd: dir, stdio: "ignore" });
  const tarball = readdirSync(out).find((f) => f.endsWith(".tgz"));
  execFileSync("tar", ["-xzf", join(out, tarball), "-C", out]);
  const pkgDir = join(out, "package");
  const manifest = read(pkgDir);
  for (const field of ["dependencies", "peerDependencies", "optionalDependencies"]) {
    for (const dep of Object.keys(manifest[field] ?? {})) {
      if (privateNames.has(dep)) problems.push(`${manifest.name}: ${field} names private ${dep}`);
      if (String(manifest[field][dep]).startsWith("workspace:"))
        problems.push(`${manifest.name}: ${dep} is workspace:`);
    }
  }
  const walk = (d) => {
    for (const entry of readdirSync(d)) {
      const path = join(d, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (/\.(m?js|d\.m?ts)$/.test(path)) {
        const text = readFileSync(path, "utf8");
        const self = new RegExp(`["']${manifest.name}/_internal/([^"']+)["']`, "g");
        for (const [, file] of text.matchAll(self)) {
          if (!existsSync(join(pkgDir, "dist/_internal", file)))
            problems.push(
              `${manifest.name}: ${path.slice(pkgDir.length + 1)} imports _internal/${file}, not packed`,
            );
        }
        for (const name of privateNames) {
          if (text.includes(`"${name}"`) || text.includes(`"${name}/`) || text.includes(`'${name}`)) {
            problems.push(`${manifest.name}: ${path.slice(pkgDir.length + 1)} imports private ${name}`);
          }
        }
      }
    }
  };
  walk(pkgDir);
  console.log(`${manifest.name}@${manifest.version}: checked`);
}
if (problems.length > 0) {
  console.error(problems.join("\n"));
  process.exit(1);
}
