import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("the guide starts with its title and has no conflict marker", () => {
  const text = readFileSync("docs/guide.md", "utf8").replace(/\r\n/g, "\n");
  assert.ok(text.startsWith("# Guide\n"));
  assert.ok(!/^(<<<<<<<|=======|>>>>>>>)/m.test(text));
});
