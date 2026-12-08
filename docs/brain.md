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
    2026-12-10-T-0042-run-the-tests-with-npm-test.md   What was learned from a failure or a correction
```

A new product gets this folder from a stack profile's template (`apptoria new <project> --stack web`, [operations.md](operations.md#9-starting-a-new-product)). The templates live in `brain/templates/<profile>/` of the factory brain, which agents never read; the profile itself is a normal entry, `brain/stacks/<profile>.md`.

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

Decisions are never deleted. If they change, a new one is written that marks the previous one as `superseded by`. A decision the factory recorded and the Operator later reverts gets `Status: withdrawn (T-NNNN reverted)`.

A decision the brain writer recorded from an answer quotes the question and the answer verbatim under `## Context` (`- Question: "Where should notes be stored?" Answer (operator): "In one JSON file"`), so the Operator's approval compares the model's wording with what was actually said.

### Lesson format

```markdown
# Run the tests with npm test   (example)

- Status: active              (active | retired | superseded by <file name>)
- Date: 2026-12-10
- Author: factory (task T-0042)
- Scope: project              (factory | project)
- Applies to: builder         (supervisor | builder | reviewers | approver | all)
- Tags: tests, npm
- Trigger: 3f9a0c1d2b4e5f60   (the failure signature it answers, when it came from failures)

## Situation
What happened.

## Guidance
What to do instead, starting with one sentence agents can follow.

## Evidence
- T-0042: Bash refused by G4 (2x): ...
```

Glossary terms are appended as one line under `## Terms` of `glossary.md`, and conventions as one line under `## Learned conventions` of `conventions.md` (at most 20).

## How agents query it

1. **Always-loaded core, and a bounded part of the rest.** `product.md`, `architecture.md`, and `conventions.md` are loaded in full into every agent's system prompt. They are short by design (target: under 4,000 tokens combined) and benefit from prompt caching, so their cost is minimal. From milestone 5 the rest of the brain block has fixed limits, so it does not grow with the age of a product:
   - a decisions index of the current decisions only (`accepted` and `proposed`), the product's own first, then ranked by words of the task: at most 40 lines (`learning.decisionIndexLines`), then `N more decisions: find them with brain_search`;
   - at most 30 paths of other entries; lessons are not listed one by one, only `N lessons: find them with brain_search (tag or words)`;
   - a guidance block chosen by code for the machine and the task, at most 6 lines and 1,500 characters: active lessons whose `Applies to` names the machine's group, the project's first, then those whose trigger failed in the last 30 days, then by words. The Supervisor, the builder, the reviewers, and the approver get it; the normalizer, the risk classifier, and the brain writer do not.
2. **On-demand search.** Everything else (decisions, lessons, glossary) is exposed through MCP tools `brain_search(query, tags)` and `brain_read(path)`. The agent looks up what it needs.
3. **Phase 1:** search is by text and tags, in memory over the Markdown files of both layers. Enough for hundreds of entries. The tool contract (`packages/brain-mcp`, an in-process tool server named `brain`, read-only by construction):
   - `brain_search({ query, tags?, layer?, limit? })`: `query` is 1 to 200 characters, `tags` (up to 8) must all be present, `layer` is `factory` or `project`, `limit` is 1 to 20 (default 8). Scoring: 3 points per query word found in the title or tags, 1 per hit in the body (at most 5 per word). Ties put the project layer first, then sort by path. Returns JSON `{ results: [{ layer, path, title, status, tags, snippet, score }], total }` with snippets of at most 240 characters.
   - `brain_read({ path, layer? })`: `path` must look like `brain/<name>.md` (forward slashes, no `..`). Without `layer` it returns the project entry if one exists, else the factory one, and says when the other layer has the same path. `brain/security.md` returns the factory rules followed by the project rules, with a note that the factory rules cannot be relaxed. Text over 60,000 characters is cut with a notice. An unknown path is an error that suggests the three closest paths.
   - Lessons carry their status and tags in the results, and an entry whose status starts with `superseded`, `retired`, or `withdrawn` scores a quarter of its points, so current entries come first and old ones stay findable.
   - Entries are read at call time, so the project layer reflects the task's worktree. The Supervisor, the builder, the four reviewers, and the approver get the tools; the normalizer reads no brain. The hook policy allows only these two tools of the `brain` server, and the tool names are pre-approved for the engine, so the engine never refuses them.
4. **Phase 2+:** a semantic index (pgvector in Postgres) is added and rebuilt on every merge to `main`. Markdown stays the source of truth; the index can be deleted and regenerated.
5. **Rule in every agent's prompt:** "Before proposing a technology, pattern, or structure, search the brain. If your proposal contradicts an accepted decision, stop and explain it in your output instead of continuing."
6. **Always cite.** When an agent uses the brain to resolve something (in requirements analysis, the plan, or a review), it says so and links the exact path. In the internal plan this shows up in the sources table as "Resolved with the brain". The citation is for the Operator only: it is never shown to Clients or phase 3 Users. See [intake-questionnaire.md](intake-questionnaire.md).
7. **Verification in code:** the code reviewer receives the list of accepted decisions that touch the diff's paths and must confirm, one by one, in its `review.json`, that they are respected.

## How it's written

Code is the only writer of brain files; no agent writes the brain (decision 0023, amending the first version of this section).

- **Humans:** the Operator edits a product's `brain/` by hand and commits; no hook stops that. Tasks of kind `brain` ("record that ...") are later work. The tracked brain of the factory folder changes only through the Operator's own commits.
- **The brain writer** (machine `brainWriter`, Sonnet 5.5 by default) runs in the `learning` step after a merge, only when the task has something to learn from: an answered question, a review round beyond the first, the Operator's comments, or a guidance failure record. It reads the brain through the two read-only tools and proposes decisions, lessons, glossary terms, and conventions, each with evidence from the task (an answer, the request, a review finding, an Operator comment, a failure record). It writes no file. Per task at most 3 lessons, 2 decisions, 3 glossary terms, and 1 convention.
- **Code** validates and deduplicates the proposals, sets each entry's level, renders the files, and commits them as a brain change: one commit that touches only `brain/` on the short-lived branch `factory/brain/T-NNNN` from the default branch tip, the `brain-gate` check, and a merge commit. Nothing is pushed. The level is set by code from the kind, never by the model:
  - project lessons and glossary terms apply on their own when automatic merge and `learning.autoApply` are on;
  - decisions, conventions, anything that supersedes an entry, and every factory-wide lesson wait for `apptoria brain approve`;
  - `brain/security.md`, `brain/factory.json`, and any path outside `brain/` are never changed by the factory, for either actor. `product.md`, `architecture.md`, and `ui.md` are not written either: the writer proposes a decision instead.
- **Questionnaire answers** that apply beyond one task become decisions after the Operator approves them, so the next task is not asked again ([intake-questionnaire.md](intake-questionnaire.md)).
- **Failures:** failure records of class `guidance` (an agent or its work was corrected) can become lessons. Failures that are factory defects are never turned into guidance, because guidance that works around a factory bug would hide it; they are listed by `apptoria failures` and fixed in code.
- **Factory-wide lessons** never go into the tracked brain. After approval they are written to `<APPTORIA_HOME>/learned/brain/lessons/`, read as part of the factory layer by every product of that data folder (the tracked file wins on the same path), included in `apptoria backup`, and moved to `learned/removed/` when reverted. `apptoria brain promote` prints how to copy one into the tracked brain through a normal pull request.
- **Undo:** `apptoria brain revert T-NNNN` retires a lesson, withdraws a decision, restores a status line, or removes an appended line, with a new commit. Files are never deleted.
- **Protection hook:** the guard denies every agent a write under `brain/` (rule B3); the brain writer has no write tool at all.

## Layers (phases 2 and 3)

| Layer | Where it lives | Examples |
|---|---|---|
| Factory | `brain/` in `codxel/apptoria` | Default stack, stack profiles, how specs are written, universal security rules |
| Client | Private `brain-<client>` repo, never shared with the Client | Client persona, brand, language, integrations they use (WhatsApp, invoicing) |
| Project | `brain/` in the app's repo | Decisions for that specific app |

When context is loaded, the three are combined and the most specific wins (project over client over factory), except for the factory's `security.md`, which can never be relaxed.

The vertical templates from the business plan (for example, "inventory management for distributors") will be base brains copied when a new project is created.
