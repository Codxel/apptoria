# Conventions

## Language

- **Repository language is US English:** code, comments, docs, brain entries, file names, commit messages, PR titles and descriptions, and issue text written by the factory.
- **Client-facing content** (app UI copy, questionnaires, plans and previews shared with a Client or User) is written in Spanish or English depending on the client. Apps are bilingual by default.
- No em dashes in any writing.

## Code

- Strict TypeScript, ESM, Node 22 or later, pnpm.
- Tests with Vitest. TDD: failing test first, then minimal code, then refactor.
- Commits in a product follow Conventional Commits without the task ID, trailers, or tool names: `feat: add order list`. The task ID stays in the factory's audit log; product files never carry it or the factory's name.
- One branch and one merge per task; once a product is on GitHub, one PR per task. The merge or PR description links to the spec and summarizes the reviews.
- No secrets in code or logs.
- Refer to people by role (Operator, Client, User), never by name (see [glossary.md](glossary.md)).
