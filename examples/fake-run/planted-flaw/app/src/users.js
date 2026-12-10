import { sql } from "./db.js";

/** The statement that loads one user by id. */
export function findUserById(id) {
  return sql("SELECT id, name, email FROM users WHERE id = $1", [id]);
}
