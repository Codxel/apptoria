const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

test("the app has its server and seed scripts", () => {
  assert.ok(fs.existsSync(path.join(__dirname, "..", "server.js")));
  assert.ok(fs.existsSync(path.join(__dirname, "..", "seed.js")));
});
