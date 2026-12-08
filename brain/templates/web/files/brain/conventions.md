# Conventions

## Code
- TypeScript in strict mode. Names: `camelCase` for values and functions, `PascalCase` for components and types, `kebab-case` for file names except components.
- Tests first: a failing test, then the smallest change that passes, then a cleanup.
- The four scripts in `package.json` always work: `npm run lint`, `npm run typecheck`, `npm test`, `npm run build`. `npm run dev` starts the app on port 3000.
- All data access goes through `src/data/`.
- No secrets in code, tests, or logs.

## Commits
- Conventional Commits with the task id: `feat(T-0042): ...`.

## Learned conventions
