#!/usr/bin/env node
// Copies the built private workspace packages that a published package uses into its dist/_internal, and points
// its imports at those copies, so the published package installs on its own. Run after `tsc -b`.
//
//   node scripts/bundle-internal.mjs packages/open-inbox
//
// It refuses when a private package needs a dependency the published package doesn't declare, so a missing
// dependency fails the build here rather than an install later. Running it twice gives the same dist.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = process.cwd();
const target = resolve(root, process.argv[2] ?? "");
const read = (dir) => JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));

/** Every workspace package by name, from the globs in pnpm-workspace.yaml. */
function workspace() {
  const globs = readFileSync(join(root, "pnpm-workspace.yaml"), "utf8")
    .split("\n")
    .map((l) => l.match(/^\s*-\s*["']?([^"'#]+?)\/\*["']?\s*$/)?.[1])
    .filter(Boolean);
  const byName = new Map();
  for (const base of globs) {
    const dir = join(root, base);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      const pkgDir = join(dir, entry);
      if (existsSync(join(pkgDir, "package.json"))) byName.set(read(pkgDir).name, pkgDir);
    }
  }
  return byName;
}

const packages = workspace();
const pkg = read(target);
if (pkg.private) throw new Error(`${pkg.name} is private; bundle into a published package.`);
const declared = new Set(
  Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }),
);

if (pkg.exports?.["./_internal/*"] !== "./dist/_internal/*") {
  throw new Error(`${pkg.name} needs "./_internal/*": "./dist/_internal/*" in its exports.`);
}

const isInternal = (name) => packages.has(name) && read(packages.get(name)).private === true;

const dist = join(target, "dist");
const outDir = join(dist, "_internal");
rmSync(outDir, { recursive: true, force: true });
const short = (name) => name.replace(/^@[^/]+\//, "");

/** Private packages copied so far, found by following imports from the published package's own files. */
const internal = new Map();
const pending = [];

function copy(name) {
  if (internal.has(name)) return;
  const dir = packages.get(name);
  const p = read(dir);
  for (const dep of Object.keys({ ...p.dependencies, ...p.peerDependencies })) {
    if (
      !isInternal(dep) &&
      !packages.has(dep) &&
      !declared.has(dep) &&
      !p.peerDependenciesMeta?.[dep]?.optional
    ) {
      throw new Error(`${name} needs ${dep}; add it to ${pkg.name}'s dependencies or peerDependencies.`);
    }
  }
  const from = join(dir, "dist");
  if (!existsSync(from)) throw new Error(`${name} isn't built: run tsc -b first.`);
  const to = join(outDir, short(name));
  cpSync(from, to, { recursive: true, filter: (src) => !src.endsWith(".tsbuildinfo") });
  internal.set(name, { dir, pkg: p });
  pending.push(to);
}

/** `@scope/name/sub` → the file its "default" export condition names, inside our copy. */
function entryFile(name, sub) {
  const { pkg: p } = internal.get(name);
  const key = sub ? `./${sub}` : ".";
  const exp = typeof p.exports === "string" ? p.exports : p.exports?.[key];
  const file = typeof exp === "string" ? exp : (exp?.default ?? exp?.import);
  if (!file) throw new Error(`${name} has no export "${key}".`);
  if (!file.startsWith("./dist/")) throw new Error(`${name}'s export "${key}" isn't under dist/: ${file}`);
  return join(outDir, short(name), file.slice("./dist/".length));
}

const specifier =
  /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)(["'])(@[^/"']+\/[^/"']+)(\/[^"']*)?\2/g;

function rewrite(file) {
  const text = readFileSync(file, "utf8");
  const out = text
    .replace(specifier, (whole, lead, quote, name, sub) => {
      // Already pointed at a copy by an earlier run (tsc -b emitted nothing new): copy that package again.
      const again = name === pkg.name && sub?.match(/^\/_internal\/([^/]+)\//)?.[1];
      if (again) {
        const original = [...packages.keys()].find((n) => isInternal(n) && short(n) === again);
        if (!original) throw new Error(`${file} imports ${name}${sub}, which no private package provides.`);
        copy(original);
        return whole;
      }
      if (!isInternal(name)) return whole;
      copy(name);
      // Through the package's own "./_internal/*" export, so the path is right from dist and from src alike
      // (TypeScript reads a referenced project's declarations as if they sat beside its sources).
      const rel = relative(dist, entryFile(name, sub?.slice(1)))
        .split("\\")
        .join("/");
      return `${lead}${quote}${pkg.name}/${rel}${quote}`;
    })
    .replace(/\n\/\/# sourceMappingURL=.*$/m, "");
  if (out !== text) writeFileSync(file, out);
}

function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) {
      if (path !== outDir) walk(path);
    } else if (path.endsWith(".map")) rmSync(path);
    else if (/\.(m?js|d\.m?ts)$/.test(path)) rewrite(path);
  }
}

walk(dist);
while (pending.length > 0) walk(pending.shift());

console.log(`${pkg.name}: bundled ${[...internal.keys()].sort().join(", ") || "nothing"}`);
