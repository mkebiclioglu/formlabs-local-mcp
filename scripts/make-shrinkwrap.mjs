#!/usr/bin/env node
// Writes npm-shrinkwrap.json for the published package: package-lock.json without
// the dev-only packages. npm honors a dependency's shrinkwrap, so
// `npx formlabs-local-mcp@X.Y.Z` installs exactly the versions that release was
// tested with. A full lockfile will not do: npm would install the dev tree too.
//
// Runs from `prepack`; `postpack` runs it with --clean. Never leave the file in
// the working tree: npm prefers it over package-lock.json.
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const OUT = "npm-shrinkwrap.json";

function resolveDep(packages, from, name) {
  let dir = from;
  for (;;) {
    const candidate = `${dir ? `${dir}/` : ""}node_modules/${name}`;
    if (packages[candidate]) return candidate;
    if (!dir) return undefined;
    const cut = dir.lastIndexOf("/node_modules/");
    dir = cut === -1 ? "" : dir.slice(0, cut);
  }
}

export function productionShrinkwrap(lock) {
  if (lock.lockfileVersion !== 3 || !lock.packages?.[""]) {
    throw new Error("package-lock.json must be lockfileVersion 3");
  }
  const packages = {};
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (entry.dev) continue;
    if (path === "") {
      const root = { ...entry };
      delete root.devDependencies;
      packages[path] = root;
    } else {
      if (entry.link || !entry.resolved?.startsWith("https://registry.npmjs.org/") || !entry.integrity) {
        throw new Error(`${path} must come from the npm registry with an integrity hash`);
      }
      packages[path] = entry;
    }
  }
  for (const [path, entry] of Object.entries(packages)) {
    for (const name of Object.keys(entry.dependencies ?? {})) {
      if (!resolveDep(packages, path, name)) {
        throw new Error(`${path || "the package"} needs ${name}, which is not locked as a production dependency`);
      }
    }
  }
  return { ...lock, packages };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--clean")) {
    rmSync(OUT, { force: true });
  } else {
    const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
    writeFileSync(OUT, `${JSON.stringify(productionShrinkwrap(lock), null, 2)}\n`);
  }
}
