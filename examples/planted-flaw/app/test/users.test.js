import assert from "node:assert/strict";
import test from "node:test";
import { sql } from "../src/db.js";
import { findUserById } from "../src/users.js";

test("findUserById passes the id as a value", () => {
  assert.deepEqual(findUserById(7), {
    text: "SELECT id, name, email FROM users WHERE id = $1",
    values: [7],
  });
});

test("sql refuses a statement whose values do not match its placeholders", () => {
  assert.throws(() => sql("SELECT 1 WHERE a = $1", []), /Expected 1 values/);
});
