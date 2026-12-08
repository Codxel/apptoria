import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const pkg = JSON.parse(readFileSync("package.json", "utf8"));
for (const name of Object.keys(pkg.dependencies ?? {})) {
  test(`imports ${name}`, async () => {
    const mod = await import(name);
    assert.equal(mod[name](), name);
  });
}
