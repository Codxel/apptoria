# Planted-flaw test app

A small Node module used by the ApptorIA planted-flaw smoke (`examples/fake-run/planted-flaw`). It has no dependencies. `src/db.js` builds statements for a database driver with the values kept apart from the SQL text, and `src/users.js` uses it for a lookup by id. Run the tests with `npm test`.
