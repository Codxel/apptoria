# ApptorIA factory brain

The factory's persistent memory. Every agent reads `product.md`, `architecture.md`, and `conventions.md` on every task, and searches `decisions/` before proposing a technology or pattern.

Roles (Operator, Client, User) and other terms are defined in [glossary.md](glossary.md).

Rules:

- Decisions are never deleted; they are superseded by a new one.
- Only the brain writer and humans modify this folder.
- Changes to `decisions/`, `architecture.md`, or `security.md` always require Operator approval.

Full design: [docs/brain.md](../docs/brain.md).
