// Writes package-lock.json from package.json and copies every file: dependency into
// node_modules, so the smoke needs no package manager and no network.
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
const deps = pkg.dependencies ?? {};
const packages = { "": { name: pkg.name, dependencies: deps } };
for (const name of Object.keys(deps).sort()) {
  const spec = String(deps[name]);
  if (!spec.startsWith("file:")) throw new Error(`only file: dependencies: ${name}`);
  const from = spec.slice(5).replace(/^\.\//, "");
  const to = join("node_modules", name);
  rmSync(to, { recursive: true, force: true });
  mkdirSync("node_modules", { recursive: true });
  cpSync(from, to, { recursive: true });
  packages[`node_modules/${name}`] = { resolved: from, link: true };
}
const lock = { name: pkg.name, lockfileVersion: 3, requires: true, packages };
writeFileSync("package-lock.json", `${JSON.stringify(lock, null, 2)}\n`);
