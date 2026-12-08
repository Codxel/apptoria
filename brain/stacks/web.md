# Web stack profile

- Status: active
- Tags: stack, web, nextjs, typescript, postgres, tailwind
- Template: brain/templates/web (copied by `apptoria new <project> --stack web`)

The default stack for a web app with a database (decision 0004, still proposed). A default, not a restriction: the Product Supervisor picks another stack when the product needs one (decision 0014).

## Stack
- Next.js with the App Router, TypeScript in strict mode, Tailwind for styles.
- Postgres as the database once the product needs one.
- npm as the package manager. Scripts in `package.json`: `lint`, `typecheck`, `test`, `dev`, `build`, `preview`, `seed:preview`.
- Previews follow the "Previews" section of the template's `brain/conventions.md`: `preview` binds to `127.0.0.1` on `PORT`, the app shows the banner from the `APP_PREVIEW` variables, and `seed:preview` with `PREVIEW.md` give fictional sample data.

## How to build it
- No project generator. The builder writes `package.json` and the files itself, then runs `npm install`. The guard refuses `npx` without `--no-install` and `pnpm dlx`.
- Data access lives behind one module (for example `src/data/`). It has an in-memory implementation that the tests use, so verification needs no running database in phase 1. The Postgres implementation sits behind the same interface.
- Tests first, with the test runner the first task picks; `npm test` runs them without a network or a database.
- Pages and components are accessible: labels on every input, keyboard navigation, enough contrast.

## Not decided here
- Hosting is deferred (decision 0013).
- Authentication, payments, and other services are decided per product, as decisions of its own brain.
