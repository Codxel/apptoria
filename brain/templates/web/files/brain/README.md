# {{projectName}} brain

The product's persistent memory. Every agent reads `product.md`, `architecture.md`, and `conventions.md` on every task, and searches `decisions/` and `lessons/` before proposing a technology or pattern.

Rules:

- Decisions are never deleted; they are superseded by a new one, or withdrawn.
- Only the factory, through its brain changes, and humans modify this folder.
- Changes to `decisions/`, `conventions.md`, `architecture.md`, or `security.md` always require Operator approval.
- `security.md` and `factory.json` change only by the Operator's own commit.
- The factory's own rules always apply; this brain adds to them and never relaxes them.
