# Conventions

## Code
- TypeScript in strict mode. Names: `camelCase` for values and functions, `PascalCase` for components and types, `kebab-case` for file names except components.
- Tests first: a failing test, then the smallest change that passes, then a cleanup.
- The four scripts in `package.json` always work: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`. `npm run dev` starts the app on port 3000.
- All data access goes through `src/data/`.
- No secrets in code, tests, or logs.

## Commits
- Conventional Commits without task ids, trailers, or tool names: `feat: add order list`.

## Previews
- `npm run preview` starts the app for a preview. It listens on the port in `PORT` and only on `127.0.0.1` (Next.js: `next dev -H 127.0.0.1`).
- When `APP_PREVIEW` is `1`, the root layout shows a banner at the top of every page with the text of `APP_PREVIEW_LABEL`, read on the server. Without the variable there is no banner. `APP_PREVIEW_TASK`, `APP_PREVIEW_ID`, `APP_PREVIEW_DATE`, and `APP_PREVIEW_URL` are set too.
- `npm run seed:preview` loads fictional sample data and one test user per role. With in-memory data, the app loads the same sample data at start when `APP_PREVIEW` is `1`. Never real data.
- `PREVIEW.md` at the repository root lists the test users and what the sample data contains.
- A preview does not read `.env` files. Settings come from the environment and from defaults in the code.

## Learned conventions
