# The brain: the factory's persistent memory

## What it's for

If the factory forgets context, every task starts from scratch. The example from the video: three months ago the team chose Postgres, and an agent with no memory proposes MySQL while optimizing the database. The brain prevents that. Every decision is recorded, and every agent consults it before writing a spec, code, or a review.

## Requirements

1. **Auditable:** we know who wrote each entry, when, and why. That is why it lives in git.
2. **Human-readable:** the Operator can read it and correct it directly or through a reviewed change.
3. **Cheap to query:** an agent doesn't load the whole brain; it loads what's relevant to its task.
4. **Hard to corrupt:** agents cannot delete or rewrite decisions; they can only propose new entries that supersede them.
5. **Layered:** what applies to the whole factory, to a client, and to a project is stored separately.

## Structure

Every repository the factory builds has a `brain/` folder. The factory also has its own global brain (the one in this repo).

```
brain/
  README.md            Index and how to use the brain
  product.md           What the app is, who it's for, user persona, language, tone
  architecture.md      Stack, layers, modules, data flow, integrations
  conventions.md       Code style, naming, tests, folder structure, commits
  security.md          Sensitive data, authentication, rules that are never broken
  ui.md                Visual guide: colors, typography, components, accessibility
  glossary.md          Roles and the client's business terms (order, route, SKU, ...)
  decisions/
    0001-title.md      One decision per file (ADR format)
    0002-title.md
  lessons/
    2026-12-10-T-0042.md   What was learned from a failure or an approver rejection
```

### Decision format

```markdown
# 0042. Postgres as the database   (example)

- Status: accepted            (proposed | accepted | superseded by 00XX)
- Date: 2026-12-05
- Author: Operator | factory (task T-0042)
- Scope: project              (factory | client | project)
- Tags: database, backend

## Context
Why a decision was needed.

## Decision
What was decided, in one or two sentences.

## Consequences
What it implies for future code. What is now off-limits.
```

Decisions are never deleted. If they change, a new one is written that marks the previous one as `superseded by`.

## How agents query it

1. **Always-loaded core.** `product.md`, `architecture.md`, and `conventions.md` are loaded in full into every agent's system prompt. They are short by design (target: under 4,000 tokens combined) and benefit from prompt caching, so their cost is minimal.
2. **On-demand search.** Everything else (decisions, lessons, glossary) is exposed through MCP tools `brain_search(query, tags)` and `brain_read(path)`. The agent looks up what it needs.
3. **Phase 1:** search is by text and tags, in memory over the Markdown files of both layers. Enough for hundreds of entries. The tool contract (`packages/brain-mcp`, an in-process tool server named `brain`, read-only by construction):
   - `brain_search({ query, tags?, layer?, limit? })`: `query` is 1 to 200 characters, `tags` (up to 8) must all be present, `layer` is `factory` or `project`, `limit` is 1 to 20 (default 8). Scoring: 3 points per query word found in the title or tags, 1 per hit in the body (at most 5 per word). Ties put the project layer first, then sort by path. Returns JSON `{ results: [{ layer, path, title, status, tags, snippet, score }], total }` with snippets of at most 240 characters.
   - `brain_read({ path, layer? })`: `path` must look like `brain/<name>.md` (forward slashes, no `..`). Without `layer` it returns the project entry if one exists, else the factory one, and says when the other layer has the same path. `brain/security.md` returns the factory rules followed by the project rules, with a note that the factory rules cannot be relaxed. Text over 60,000 characters is cut with a notice. An unknown path is an error that suggests the three closest paths.
   - Entries are read at call time, so the project layer reflects the task's worktree. The Supervisor, the builder, the four reviewers, and the approver get the tools; the normalizer reads no brain. The hook policy allows only these two tools of the `brain` server, and the tool names are pre-approved for the engine, so the engine never refuses them.
4. **Phase 2+:** a semantic index (pgvector in Postgres) is added and rebuilt on every merge to `main`. Markdown stays the source of truth; the index can be deleted and regenerated.
5. **Rule in every agent's prompt:** "Before proposing a technology, pattern, or structure, search the brain. If your proposal contradicts an accepted decision, stop and explain it in your output instead of continuing."
6. **Always cite.** When an agent uses the brain to resolve something (in requirements analysis, the plan, or a review), it says so and links the exact path. In the internal plan this shows up in the sources table as "Resolved with the brain". The citation is for the Operator only: it is never shown to Clients or phase 3 Users. See [intake-questionnaire.md](intake-questionnaire.md).
7. **Verification in code:** the code reviewer receives the list of accepted decisions that touch the diff's paths and must confirm, one by one, in its `review.json`, that they are respected.

## How it's written

- **Product Supervisor:** proposes entries for its product (`product.md`, glossary terms, product decisions) when a task or an answer settles something durable.
- **Humans:** the Operator edits the brain directly or asks the factory to "record that..." (a task of kind `brain`).
- **Questionnaire answers:** answers that apply beyond one task (for example, "drivers only see their own orders") are proposed as brain entries so they aren't asked again.
- **Factory:** after each merge, the brain writer (Sonnet 5.5) compares the spec, the diff, and the review history, and proposes only what's new: a decision, a convention, or a lesson. It proposes it as a small change to `brain/` on its own branch, through the same merge gate.
  - Lessons and glossary: low risk, merged automatically.
  - Decisions and changes to `architecture.md` or `security.md`: high risk by rule, always approved by the Operator.
- **Protection hook:** no agent except the brain writer can modify `brain/`. A builder that tries to edit it is blocked by the hook.

## Layers (phases 2 and 3)

| Layer | Where it lives | Examples |
|---|---|---|
| Factory | `brain/` in `codxel/apptoria` | Default stack, stack profiles, how specs are written, universal security rules |
| Client | Private `brain-<client>` repo, never shared with the Client | Client persona, brand, language, integrations they use (WhatsApp, invoicing) |
| Project | `brain/` in the app's repo | Decisions for that specific app |

When context is loaded, the three are combined and the most specific wins (project over client over factory), except for the factory's `security.md`, which can never be relaxed.

The vertical templates from the business plan (for example, "inventory management for distributors") will be base brains copied when a new project is created.
