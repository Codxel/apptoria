# ApptorIA factory brain

The factory's persistent memory. Every agent reads `product.md`, `architecture.md`, and `conventions.md` on every task, and searches `decisions/` before proposing a technology or pattern.

Roles (Operator, Client, User) and other terms are defined in [glossary.md](glossary.md).

Rules:

- Decisions are never deleted; they are superseded by a new one. Lessons are retired, not deleted.
- Only humans modify this folder. The brain writer proposes entries for a product's brain and code writes them there (decision 0023); the factory never writes this tracked folder.
- In a product's brain, changes to `decisions/`, conventions, and anything that supersedes an entry always require Operator approval; the factory applies only project lessons and glossary terms on its own, and never changes `security.md` or `factory.json`.
- Factory-wide lessons the factory learned live outside this folder, in `<APPTORIA_HOME>/learned/brain/`, and are read as part of this layer. Moving one here is a normal pull request (`apptoria brain promote`).
- `templates/` holds the starting brains of `apptoria new`; agents do not read it. `stacks/` holds the stack profiles.

Full design: [docs/brain.md](../docs/brain.md).
