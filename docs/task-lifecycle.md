# Task lifecycle

## The Task object

Everything that enters the factory becomes a `Task`. It is the only format the machines know.

```ts
type Task = {
  id: string;               // "T-0042"
  tenantId: string;         // "codxel" in phase 1; a client in phase 2+
  projectId: string;        // target product, e.g. "inventory-demo" (a local repo in phase 1)
  source: "manual" | "github_issue" | "sentry" | "brain" | "preview_feedback";
  kind: "feature" | "bugfix" | "chore" | "new_project" | "brain";
  title: string;
  description: string;      // clean text, in the original language
  attachments: string[];    // paths or URLs of traces, screenshots, issues
  priority: "low" | "normal" | "urgent";
  requestedBy: string;      // who asked for it (for audit and permissions)
  budgetUsd: number;        // spend cap for the whole task
  previews: PreviewConfig;  // see previews.md; default "auto" for every kind (milestone 8)
  language: "es" | "en";    // requester's language for questionnaires and client plans (default "en")
  createdAt: string;
};
```

## States

```mermaid
stateDiagram-v2
    [*] --> queued: normalizer creates the task
    queued --> analyzing: capacity available (Supervisor, analyze mode)
    analyzing --> awaiting_answers: ambiguous points (questionnaire)
    awaiting_answers --> analyzing: requester answers
    analyzing --> plan_ready: no ambiguous points (Supervisor, plan mode)
    plan_ready --> plan_review: needs human approval
    plan_review --> building: Operator approves (phase 2: after checking with the Client)
    plan_review --> analyzing: keep refining
    plan_review --> cancelled: requester cancels
    plan_ready --> building: no approval needed
    plan_ready --> awaiting_turn: a task ahead holds a file of the plan
    plan_review --> awaiting_turn: the same, after the Operator approved
    awaiting_turn --> building: its turn came, or the Operator skipped it
    building --> analyzing: at build start the plan no longer fits the default branch
    building --> verifying: builder finishes an increment
    verifying --> building: CI fails (max 3)
    verifying --> previewing: increment green and preview due
    previewing --> building: preview recorded, increments left
    previewing --> reviewing: preview recorded, last increment
    previewing --> analyzing: preview recorded, feedback waiting
    verifying --> building: increment green, increments left
    verifying --> analyzing: increment green, feedback waiting
    verifying --> reviewing: last increment green
    plan_ready --> reviewing: plan updated by feedback, every increment built
    plan_review --> reviewing: the same, after the Operator approved
    reviewing --> approving: 4 reviews ready
    approving --> building: changes requested (max 3 rounds)
    approving --> risk: approved
    risk --> automerge: risk gate passed (low risk, up to date, automatic merge on)
    risk --> verifying: default branch moved, synced with no builder
    risk --> building: default branch moved, the sync needs the builder
    verifying --> risk: synced head verified, approval carried
    automerge --> risk: default branch moved before the merge
    human_review --> risk: Operator approves, default branch moved (sync first)
    risk --> human_review: medium or high risk, or the gate did not pass
    human_review --> merged: Operator approves (apptoria approve)
    human_review --> building: Operator requests changes
    automerge --> merged: the factory merges into the local default branch
    automerge --> human_review: merge refused
    merged --> learning: brain writer
    learning --> done
    analyzing --> done: nothing to change (already satisfied, or the answers want nothing more)
    verifying --> done: nothing to change (the builder changed no file)
    building --> blocked: budget exhausted or round limit
    approving --> blocked: 3 rounds without approval
    blocked --> building: Operator gives instructions
    blocked --> reviewing: retry a failed review or approval step, or every requested change accepted
    blocked --> analyzing: Operator gives instructions (no approved plan yet)
    blocked --> risk: resume a task blocked at risk or automerge
    blocked --> verifying: resume a task blocked at previewing
    blocked --> cancelled
    done --> [*]
    cancelled --> [*]
```

In phase 1 each state is a row in the local SQLite database, and `apptoria status` shows every task and its state in the terminal, with a `Waiting for you` block for every task in `awaiting_answers`, `plan_review`, `human_review`, or `blocked`, and for a task at `risk` that is not handed to the runner (a task parked by milestone 3). A task at `human_review` carries its level: `[risk high]`, `[risk medium]`, or `[risk low: <why it did not merge on its own>]`. In phase 2 the same states live in Postgres and feed a web dashboard.

Notes:

- `awaiting_answers` takes no capacity and spends no budget. Cycle details in [intake-questionnaire.md](intake-questionnaire.md).
- `awaiting_turn` (milestone 7, decision 0026, proposed) waits for another task, not for a human: a task ahead holds a file the plan names. It has no handler, so it has no lease, takes no slot, and spends nothing. It leaves only when its turn comes, the Operator skips it (`apptoria turn T-NNNN --skip`), or it is cancelled. See [File turns](#file-turns) below.
- `previewing` doesn't block the build and never waits for a server (milestone 6, decision 0025, proposed). See [Previews](#previews) below and [previews.md](previews.md).
- Any active state may go to `blocked` (budget, duration limit, a step that fails, the leak filter, a security tripwire), and any state that is not terminal may go to `cancelled`. A failed step gets a cause; a cause a retry cannot fix (for example a tool the engine refused or an invalid schema) is not retried, and after the same one twice `apptoria resume` needs `--force` (decision 0018).
- A task with nothing to build closes by itself in `done` with the note `Nothing to change: <reason>`, and no plan, build, review, risk gate, or merge follows. This happens when the Supervisor's analysis (full or light) says the product already does what the request asks (`nothingToChange`), when an answer chooses only an option the question marks as meaning nothing is to be built (`no_work_options`, internal; an answer with its own free text goes to the Supervisor instead), or, as a safety net, when the builder finishes the last increment with `completed` and the task branch has no file changed against its base (the note then gives the builder's summary). The task's files are freed and its worktree is removed. A fix round with nothing to change after a review keeps its own rule (see [Accepting findings](#accepting-findings)), and once increments are built (preview feedback) the analysis never closes the task this way. `apptoria status` lists it under `done` with the note.
- Leaving `blocked` (`apptoria resume`, instructions optional), in this order:
  - Blocked while building or verifying, with an approved plan: back to `building` (also for a fix round).
  - Blocked while reviewing or approving after the round limit (`limits.maxApprovalRounds` rounds with changes requested): back to `building` for another fix round with the Operator's instructions; rounds keep their numbers (4, 5, 6) and start a fresh cycle of the limit.
  - Blocked while reviewing or approving for another reason (a failed reviewer or approver, the budget): back to `reviewing`. Every valid artifact is reused and only what is missing runs again. The next builder run gets the instructions.
  - Otherwise: back to `analyzing` with the Operator's instructions.
  - Every instruction given with `resume --instructions` is also recorded, with its date, in `operator-instructions.jsonl` (milestone 8). From then on the reviewers and the approver get an internal "Operator decisions" block with every instruction of the task, oldest first: a decision is final for the task, so they raise no finding that only disagrees with it, but they still raise one when the code does not do what it says, or for a security problem it does not mention.
- Leaving `blocked` with `apptoria accept T-NNNN <findingId>... --reason "..."` (milestone 8): when every change the current verdict asked for is now accepted by the Operator, the task goes `blocked -> reviewing` like a resumed review round, the round's reviews are reused (same head), and approving turns the verdict into an approval by `rule`. No builder, reviewer, or approver runs. This works for a task blocked by the round limit, and for one blocked in the fix round of that verdict when the branch has no new commit. Otherwise `accept` only records the findings and `resume` sends the rest to the builder. See [Accepting findings](#accepting-findings).
- Review: the four reviewers (security, UX, UI, code) read the change with a clean context, in parallel, and never see the builder's transcript or report. The UI and UX reviewers get screenshots of the routes the plan lists in `captures` (at most 8 images a round; `both` viewports count 2), or of `ui.pages` from `brain/factory.json` when the plan lists none, or of `/`. A page that does not load (an error status or a timeout) is given to them as `not captured: <reason>` and never fails the step. The capture server gets a free port in `PORT` (never a preview port, 4300 to 4399); a start command that ignores `PORT` is captured at the product's own URL and `capture.json` says so. UX and UI are skipped by rule when the change has no UI, and carried forward from the previous round when a fix touched no UI file and none of their findings was in the fix list. From round 2, security and code are carried forward the same way (milestone 8): security reruns only when a file changed that matches a sensitive path, a manifest or lock file, a server or API route file, or config or env handling, and code only when a file changed that is not a test or a doc; either one reruns when the verdict named one of its findings. A fix limited to UI components, styles, copy, tests, or docs keeps the security review of the round before (`status: "carried_forward"`, `carriedFromRound`). A round with changes always runs at least one reviewer (code when the rules carry all four). A review already written for the same round and head is never run again, so a review round resumed after a block runs only the reviewers that did not finish. The notice says what the round did: `Review round 2: runs ui, code; carries security forward (nothing in scope changed)`. With no in-scope finding of medium severity or above, the verdict is `approve` by rule and the approver is not called; the approver can never approve over an open critical or high finding. Findings flagged as changing the scope go to the Supervisor (`scope` mode); out-of-scope ones become lines in `backlog.jsonl` and `apptoria status T-NNNN` counts them.
- After approval the same worker classifies the change (milestone 4, decision 0022). `approving` moves to `risk` with the note `Approved in round N. Classifying risk. Branch <branch>`, and two handlers follow:
  - `risk`: runs the code rules, then the classifier machine unless the rules already say high, writes `06-risk/risk.json`, and records the `risk-gate` check (`06-risk/risk-gate.json`). The check passes only for low risk or a bounded medium risk (below), a branch that is up to date with the default branch, automatic merge switched on, and no finding accepted by the Operator. Passed: `risk -> automerge` (`Risk <level>. Merging into main automatically`). Not passed: `risk -> human_review` with the note `Risk <level>: <reason>[: files]. Waiting for your review. Branch <branch>`; a medium risk adds the bounded condition that failed first (`Risk medium: <reason>. Not merged automatically: 2 review rounds. Waiting for your review. Branch <branch>`), unless that condition is the rule or level already named; a low risk that is not merged for another reason reads `Risk low, not merged automatically: <blocker text>. Waiting for your review. Branch <branch>`.
  - Before the classification, `risk` syncs a change whose default branch moved (milestone 7): see [Syncing at merge time](#syncing-at-merge-time) below. The classification and the gate always describe the head that would merge.
  - `automerge`: takes the product's merge lock, checks the gate again (automatic merge may have been turned off; a default branch that moved sends the task back to `risk` with the note `The default branch moved; syncing`), records the decision with actor `factory`, and merges the task branch into the product's local default branch with the merge commit `Merge: <title>` (no task id since milestone 8, see [No factory traces in the product](#no-factory-traces-in-the-product)). The note is `Merged automatically into main as <sha12> (risk low). Nothing was pushed`. Another merge of the same product holding the lock defers the task for a minute (`another merge of this product is in progress`). A refused merge (modified files in the main working tree, a conflict, a moved branch) goes to `human_review` with `Automatic merge refused (<reason>): <detail>. Nothing was lost: branch <branch> is intact`, keeps the branch and the worktree, and is never retried on its own.
  - A classifier that cannot answer (a failed step, a refusal, no budget left) counts as high, and the task waits at `human_review` with `Risk high: the classifier did not answer (<cause>)`. It is not blocked and nothing is retried; decision 0018 holds for the step itself.
  - After the merge, `merged -> learning` (note `Recording what was learned`) and the `learning` step records what the task settled and what failed (milestone 5, decision 0023). It never blocks: the task always ends `done`, and the end-of-task notice is `Done: merged. <note>`. Details in [The learning step](#the-learning-step) below.
  - `human_review` waits for the Operator: no lease, no slot. `apptoria approve` merges at any level; `apptoria reject --comments` sends the change back to `building`, and the next approval is classified again because the head changed.
  - A task blocked at `risk` or `automerge` (for example by the runner's crash limit) resumes at `risk`; a classification of the same head is reused, so resuming costs nothing.
- A task parked at `risk` by milestone 3 was set to `manual` by the database migration of milestone 4, so the runner never merges it by surprise. `apptoria approve` and `apptoria reject` work on it as before (approve classifies it by the rules first, which costs nothing), and `apptoria resume T-NNNN` sends it through the classifier and the new path.
- A task parked at `risk` by milestone 2 (with the older note) is decided the same way. A milestone 1 task parked at `reviewing` runs review round 1 on `apptoria resume`.

## Saving steps on small tasks and later rounds

Milestone 8 (decision 0028) removes model calls that the trial showed were not needed. The full paths stay available.

- **The light analysis and plan.** A bugfix or a chore, or a feature whose description is under 600 characters with no attachment, in a product that already has code, gets one Supervisor call (`light` mode) that returns the analysis and the plan together. When that answer has a point in a sensitive area, a contradiction with the brain, more than 3 increments, or more than 20 affected files, the full analysis and plan run instead, before any build. When it has questions for the requester, they are asked from the light analysis (it becomes round 1, with its questionnaire), and after the answers one more light call gets the light analysis and the answers: its plan stands when it fits the light limits; when it does not, its analysis stays and only the full plan step runs. The full analysis runs only when that light call fails or still has questions in round 3, and it reads the light rounds as earlier rounds. The event log says when the light analysis was reused. A new product always takes the full path. `01-spec/light/light.json` records `applied`, `fallback` with the reasons, `failed`, or `questions`, with the round. The light path writes the same analysis and plan files as the full path, so plan approval, questions, and resume work the same. `supervisor.lightPath: false` in `factory.config.ts` turns it off.
- **The project map.** Code writes a short map of the product from its tracked files at the current commit of the task branch (top folders with file counts, the route tree, files over 300 lines, test folders, package scripts, the shared files), at most 6,000 characters, cached in `project-map/<sha>.txt` of the run folder. The Supervisor (analysis, plan, light, refresh, and adjust), the builder, and the reviewers get it, with the instruction to open only the files they need instead of listing folders.
- **Format limits trimmed, not rejected.** A preview note, risk reasons, a brain entry, or a reviewer finding title over its length or count limit is trimmed to the limit and recorded as an `output.trimmed` event, instead of costing a retry. Structural errors (a missing field, an unknown value, a bad id) are still rejected.
- **The builder's first valid result stands.** When the builder's session sends a valid final result, the factory keeps it and stops the agent and every process it started (a dev server left running, for example), with `taskkill /T /F` on Windows and the process group plus its descendants on Linux. A message the session sends after that only adds its cost. The builder is also told to stop any server it starts before it finishes.

## File turns

From milestone 7 tasks of one product take turns on the files their plans name (decision 0026, proposed). It is code, never a model.

1. **The claim.** When an approved plan would start to build (`plan_ready` or `plan_review`), code turns the plan's `affectedFiles` into claim entries: paths from the repository root with forward slashes, compared without letter case on every platform; a folder counts only when the plan names one (`src/api/`) or the path is an existing folder. Globs, absolute paths, `..`, `.git`, and the repository root are refused when the plan is validated. Paths under `brain/` and the product's shared files (below) hold nothing. At most 200 entries.
2. **The turn check.** Two entries overlap when two files have the same path, or a path lies in a folder entry. A task waits exactly when it overlaps a claim ahead of it in line (first come, first served), including a task that itself waits: a later task never overtakes an earlier one on a file both want. No overlap: `building` at once, in parallel with the others. Overlap: `awaiting_turn` with the note `Waits for its turn behind T-0041: src/cart.ts (+1 more)` and an info notice; the worker exits and the slot is free. A plan with no files never waits.
3. **Who holds files.** A task holds its claim from the turn check until it is `merged` or `cancelled`: while it builds, is reviewed, waits at `human_review`, or is blocked. A task whose plan is not approved yet holds nothing. A task that already builds never goes back to waiting: files added by preview feedback or found in its commits are added to its claim (an overlap with another task is announced once and settled when the second one merges).
4. **The turn.** When the task ahead merges (in `merged`, before learning) or is cancelled, its claim is released and every waiting task with no overlap left ahead becomes `holding` and moves to `building` with the note `Its turn came: T-0041 merged`. The runner's turn tick repairs what a crash left half done, moves waiting tasks on when turns are switched off, and sends one notice a day for a task that has waited `turns.staleNoticeHours` (24) behind a task that waits for the Operator.
5. **Build start.** Every build of a task whose branch has no commit of its own starts from the current default branch tip (the branch is fast-forwarded and `workspace.baseSha` moves), whether it waited or not. Code compares the plan's files between the plan's commit and the tip. A file the plan meant to change that was deleted or renamed, a file it meant to create that now exists, or a named folder that was emptied makes the plan invalid: the task goes `building -> analyzing` with fixed feedback and is planned again once (`turns.maxReplans`); the new plan is asked for approval only when the scope changed, and a second invalid plan blocks the task. Otherwise the builder gets `01-spec/turn-note.md`, what changed in the plan's files (capped at 3,000 characters per file and 12,000 in all).
   **Refresh (milestone 8).** When a file changed on the default branch is under a path the plan names, the supervisor first runs one bounded "refresh" call: it gets the current spec, the files changed on the default branch since the plan (plan paths first, at most 200), and the project map when there is one. It may change only `affectedFiles`, `captures`, increment descriptions, and criterion routes; code applies the answer and checks it with the spec rules and `specScopeChanged`. A usable refresh replaces `01-spec/spec.json` (the plan before it is kept as `01-spec/refresh/v<N>/spec-before.json`), adds the notice `Plan refreshed against the default branch at <sha>: <what changed>`, and needs no approval; the plan version stays the same. An answer that fails the checks, changes the scope, or finds no budget left keeps the old plan with a warning event (`Warning: plan refresh failed; building with the plan as it was: ...`). The record is `01-spec/refresh/v<N>/refresh.json`. No refresh runs when no changed file of the default branch is under a plan path. The claim keeps the plan's entries; files the build touches beyond them are added as before.
6. **Skipping.** Only the Operator skips a turn: `apptoria turn T-NNNN --skip` makes the claim `holding` (with who and when), keeps its entries, and starts the task now. A collision with the task that was ahead is settled when the second of the two merges, by the sync below.

The builder's tripwire lets a default branch that moved forward through a factory merge or an Operator commit pass with a notice (`The default branch moved during the build (T-0041 merged)`); it still blocks the task when the branch went backwards, gained a commit of the task branch or a merge of one, shows a move made with the builder's reflog action, or (when the builder's identity is not the product repo's own one, or the branch has no reflog) gained a plain commit with the builder's identity. Since milestone 8 a factory merge names no task, so the merged tasks come from the merge commits recorded in their decisions.

Turns are on unless `turns.enabled` is false in the factory config, `APPTORIA_TURNS=off` for a session, or `files.turns: false` in the product's `brain/factory.json`. Off, every approved plan builds at once and no claim is written.

## Syncing at merge time

From milestone 7 a change whose default branch moved after it was reviewed is synced with it instead of waiting for the Operator. It runs at the start of the `risk` step, under the task lock, and writes only to the task worktree and the task branch; the default branch is still written only by the single merge function, after the gate.

1. **When.** The round's verdict approves the reviewed head `R`, the worktree is clean at `R`, the default branch tip `M` is not contained in `R`, the sync is on (`sync.enabled`, no `APPTORIA_SYNC=off`, no `files.sync: false` in the product), and the task has synced fewer than `sync.maxPerTask` (3) times. `risk` is reached from `approving`, from `automerge` (the default branch moved between the gate and the merge), and from `human_review` (the Operator approved, below).
2. **Classify.** Code compares the files of the change (`B..R`, `B` the merge base) with the files the default branch changed (`B..M`):
   - only `brain/` changed (not `brain/factory.json`): no sync, the head counts as up to date (`The default branch moved only in brain/ (2 commits); no sync`);
   - no file in common: `clean`;
   - only shared files in common: `shared`;
   - any other common file: `integrate` (`common_files`).
3. **Merge.** `git merge --no-ff --no-commit` of `M` into the task branch with the factory identity and hooks off. Shared files in common are computed from their three versions by their rule: `package.json` combined by added keys, `append_lines` files when both sides only added lines, `markdown_sections` files (`PREVIEW.md`, milestone 8) as the union of their sections by heading, and the lockfile never merged: the version of `M`, then the product's package manager (or `files.regenerate`) regenerates it, committed by code as `chore: regenerate the lockfile after the sync`. Otherwise code commits the merge (`Merge main at <sha12>`).
4. **Verify.** The sync opens a fix round like an Operator rejection: `verdict-<N+1>.json` by `factory`, `run.json` `reviewRound`/`fixRound`/`cycleBase` set to `N+1`, `syncCount` plus one, and `workspace.baseSha` moved to `M`. With no builder needed, code writes the unit's build report and the task goes `risk -> verifying`; the commit check also requires that no merge is in progress, `M` is in the head, and no conflict marker is left. Tests always run again.
5. **Carry.** Green with no builder: `verdict-<N+2>.json` approves the synced head by `rule` (`Carried from round N`), and the task goes `verifying -> risk`, where the synced head gets its own classification (the classifier runs again under its cap) and its own `risk-gate` check with a `sync` field. No reviewer or approver runs. Low and up to date merges on its own; anything else waits at `human_review` as usual.
6. **Integrate.** Common files, a conflict, a refused combine, a failed regeneration or install, or red tests after a combine send the round to the builder (`risk -> building`, a `sync_integrate` failure record of class `none`). A conflicted merge stays in progress in the worktree; the builder resolves it and concludes it with `git commit` (it may not reset, stash, or start a merge; code starts the merge again if it was lost). After a green integration the reviewers see only the files whose content changed since `R` (the bundle has a `scope`); `security` and `code` run, `ux` and `ui` only for a changed UI file. The approver decides as for any round, then `risk` classifies and gates the head.
7. **The Operator's approval.** `apptoria approve` on a change whose default branch moved (not only in `brain/`) records `pendingApproval` (who, when, the comments, `R`, and the risk on record), moves the task to `risk`, and answers `syncing`. When the sync needed no builder, the tests passed, and the risk of the synced head is not higher than the approved one, the task merges under that approval: `decision.json` names the merged head and `carriedFromHeadSha`, the head the Operator approved. When the risk rose or the builder ran, the approval is dropped and the change comes back to `human_review`. A sync asked for by the Operator's approval is allowed once past the limit.
8. **Limits.** At the limit the gate records `base_moved` and the task waits at `human_review` with `... (synced 3 times already)`. The last check and the merge run under a lock per product (`<home>/locks/<tenant>--<project>--merge.lock`, also taken by brain merges), so two changes cannot both pass and merge on top of each other; `approve` answers `busy` when it is held.

Events: `Sync 1 started (shared): default branch at <sha>, 2 shared files`, `Sync 1: merged main at <sha>; package.json combined ...`, `Sync 1 needs the builder (common_files): src/cart.ts`. `apptoria status T-NNNN` shows one line per sync and the count against the limit.

## The learning step

From milestone 5 the `learning` state has a real handler (decision 0023). It runs after every merge, in the runner or in the terminal, and is re-entrant.

1. **Switches.** It runs when `learning.enabled` is on in the factory config, `APPTORIA_LEARNING` is not `off`, and the product's `brain/factory.json` does not say `learning.enabled: false`. Off: the note is `Merged; learning is off`.
2. **Signals.** Code reads the run folder: answered questions, review rounds beyond the first, the Operator's comments (approve, reject, plan refinements), and failure records of class `guidance` that no learning step consumed yet. With no signal the model is not called and the note is `Merged; nothing to record` (no cost).
3. **Limits.** When the product already has `learning.maxPendingEntries` (20) entries waiting for the Operator, the step is skipped with `Merged; not learned: N brain entries of <project> wait for your approval`. With no budget left it is skipped with the limit in the note. At the daily cap the task waits at `learning` until midnight; its code is already merged.
4. **The brain writer** (machine `brainWriter`, $0.50 cap, 12 turns) reads `07-learning/input.json` and the brain through the two read-only brain tools, and proposes decisions, lessons, glossary terms, and conventions with evidence from the task. It writes no file.
5. **The proposal.** Code validates and deduplicates the answer and sets each entry's level: project lessons and glossary terms are `auto`; decisions, conventions, anything that supersedes an entry, and every factory-wide lesson need the Operator. Entries that repeat what the brain has become `duplicate`.
6. **Applying.** Entries that may apply on their own are applied right away when applying on its own is on (`learning.autoApply` and every automatic merge switch of milestone 4): one commit `Record project notes` that touches only `brain/`, on the short-lived branch `factory/brain/T-NNNN` from the default branch tip, the `brain-gate` check, and a merge commit `Merge project notes`. Nothing is pushed. A refusal (modified files in the main tree, a conflict, another brain change of the product in progress) leaves the entries waiting with the reason; `apptoria brain apply T-NNNN` retries.
7. **The note.** For example `Merged; recorded 1 lesson; 1 decision waits for your approval: apptoria brain show T-0042`, or `Merged; nothing new to record` when every proposed entry was already in the brain. A failed writer gives `Merged; learning failed (<cause>). Retry: apptoria brain learn T-NNNN` and one warning notice.

Waiting entries are records in the run folder, not branches, so nothing in the product repo goes stale while they wait. `apptoria brain list`, `show`, `approve`, `apply`, `reject`, `revert`, and `learn` are in [operations.md](operations.md#11-learning-the-brain-writer-and-failures). A reverted entry is never deleted: a lesson gets `Status: retired`, a decision `Status: withdrawn (T-NNNN reverted)`, an appended line is removed, all in one commit `Withdraw project notes` merged as `Merge withdrawn project notes`.

**Failure records.** Every failure is recorded when it happens, in `failures.jsonl` of the task and in the database: a failed step, refused tool calls (whether or not the step succeeded), a failed verification, a change requested by a reviewer, an Operator rejection, a budget or daily cap limit, a refused merge, a leak block, and the runner's crash limit. Code sets the class: `defect` (the factory's own wiring, for example a tool the engine refused; fixed in code, never turned into guidance), `environment` (the Operator's account, limits, or repo), `guidance` (an agent or its work was corrected), or `none`. Only `guidance` records reach the brain writer, and only when they repeat or belong to a failed step or a correction. The first record of a new defect sends one warning notice; `apptoria failures` lists them.

## Previews

From milestone 6 the `previewing` state has a handler. When an increment is verified, code checks whether a preview is due (the task's mode: `auto`, the default since milestone 8, after every second part of the plan and after the last part when the task changes UI, with an intermediate preview moved to the next usable part; `per_milestone` for a usable increment, `daily` at most once a local day, `every_n_tasks` at the last increment of every nth task of the product, `on_demand` and `off` only on request, and in every mode after `apptoria preview T-NNNN --now`).

1. **Due:** `verifying -> previewing` (`increment I2 green; preview due (per_milestone)`). The handler records the preview pinned at the verified commit (`ci-report.json` `headSha`), writes the "what to test" note (the `previewNote` machine, or code when the machine fails or no budget is left), and moves on in the same run. Any error becomes a notice; the handler never blocks and never waits for the preview to start.
2. **Then, as after any green increment** (`advance`): with feedback waiting, the task goes to `analyzing` with the note `Feedback P2/F1 on a preview: keep refining`; with increments left, to `building`; after the last increment, to `reviewing`. A verified fix round goes to `reviewing` and never takes feedback.
3. **Feedback at an increment boundary.** At most 10 waiting entries are taken, oldest first. The spec is copied to `01-spec/spec.v<N>.json`, `run.json` records `pendingFeedback` (the comments, for the analysis), `feedbackResume` (how many increments are built), and `consumedFeedback` (the references, so an entry is used once). The analysis and plan steps run as for a refinement; the plan must keep the built increments unchanged. With no new approval reason and no scope change the plan is approved automatically; otherwise the task waits at `plan_review` with the reason `feedback_changes_scope`. After the plan, the build resumes at the first increment that is not built, or goes to `reviewing` when every increment is built.
4. **Late feedback** (after the last increment was verified) is not analyzed: the risk gate adds the blocker `feedback_pending`, so the task does not merge on its own and waits at `human_review`.
5. **Serving** is not part of the task: the background runner starts, stops, and removes previews from the `previews` table (decision 0025). A merge or a cancel marks the task's previews for removal; failed previews become failure records (kind `preview_failed`, class `environment` or `guidance`) before the learning step reads them.

A task blocked while `previewing` (only the runner's crash limit can do that) resumes at `verifying`, which reuses the passed report and records no second preview.

## No factory traces in the product

Milestone 8 (items 24 to 27). Details and settings are in [operations.md](operations.md#15-no-factory-traces-in-the-product).

1. **Verify starts by cleaning the unit's commit messages.** At `verifying`, before the commit check, code reads the unit's own commits after its start commit. Messages with agent trailers, task ids, factory words, or what the leak filter catches are recreated on the task branch with `git commit-tree` (same trees, same dates, the neutral author), and a `commit.cleaned` event records the count and both heads. A dirty worktree, a merge commit among the commits to reword, or a commit another ref holds rewrites nothing: the commit check fails with the lines found.
2. **The `traces` check.** After the commit check, the lines the unit added (a sync round: compared with the default branch it merged) are scanned outside `brain/` for task ids and the factory's name. A hit fails the CI report's `traces` check; its reason lists `file:line: "<text>"` and becomes the builder's instruction in the next attempt. Reviewers run only after a green CI report, so this costs no review round.
3. **The neutral author.** The builder runs with `GIT_AUTHOR_*` and `GIT_COMMITTER_*` set to the product's commit author, and with its own `GIT_REFLOG_ACTION` for the tripwire. The factory's merges, sync commits, and brain changes use the same author.
4. **Brain search.** The builder's and the reviewers' `brain_search` returns only `project` layer entries; `brain_read` still opens any entry.

## Who runs a task: the runner and leases

From milestone 3 a background runner (`apptoria runner start`) runs tasks while the terminal is closed, up to `limits.maxConcurrentTasks` (3) at once, each in its own worker process and worktree. Day-to-day use is in [operations.md](operations.md); the decision is `brain/decisions/0019`.

- **Dispatch.** Each task record has `dispatch`: `runner` (the runner may pick it up) or `manual` (only a terminal command runs it). `apptoria task`, `resume`, `answer`, `plan --approve`, `approve`, and `reject` set `runner` and return at once when a runner is running; with no runner, or with `--foreground`, they run in the terminal and the task stays `manual`. Tasks created before milestone 3, and a terminal run the Operator interrupts, are `manual`, so the runner never takes over a run by surprise.
- **Runnable states.** The runner claims only a task with `dispatch = runner`, in a state that has a handler (`queued`, `analyzing`, `plan_ready`, `building`, `verifying`, `reviewing`, `approving`, `risk`, `automerge`, and `merged` and `learning`), with no live lease and no `notBefore` in the future. Waiting states (`awaiting_answers`, `plan_review`, `human_review`, `blocked`) take no slot and are never claimed; `apptoria status` lists them for the Operator. `awaiting_turn` has no handler either, so a task waiting for its turn is never claimed; the process that frees its files (or the runner's turn tick) moves it to `building`, and the runner then claims it like any other.
- **Leases.** Every run, in the runner or in a terminal, holds a lease row: who (`runner` or `cli`), host, pid, the state at the claim, and a heartbeat every 20 seconds. Capacity is the number of live leases, so a terminal run takes a slot too. A lease that stops heartbeating for 90 seconds is reaped, ending as `expired`; a worker that dies ends it as `crashed`. Both count as an abandon: the task is retried once after a delay, and after `runner.maxAbandons` (2) abandons in a row it is blocked with the log line. A lease that ends normally (`settled`) resets the count. `apptoria status T-NNNN` shows the last three leases and the abandon count.
- **Requests.** `runner stop` asks the workers to finish their current step (`yield`); `runner stop --now` and `apptoria cancel` ask them to stop (`kill`), with a 10-second grace before the process tree is killed. A stopped step runs again on the next claim; every handler is re-entrant, so resuming is running the driver again from the stored state.
- **Deferred tasks.** `notBefore` and `waitReason` hold a task back without blocking it. The daily spend cap uses them: at the cap a task waits until local midnight (`[waits until 00:00: daily spend cap]` in `apptoria status`) and the runner continues it then.
- **Task lock.** Besides the lease, `runs/T-NNNN/.lock` still prevents two runs of one task. It now holds `{"pid":1234,"createdAt":"..."}`, and a lock from before the last boot is treated as stale, so a reused pid after a reboot does not block a task forever.

## Operator decisions: review, approve, reject

A change that did not merge on its own waits at `human_review` for the Operator (decision 0021, amended by decision 0022). All three commands are free: they call no model.

- `apptoria review T-NNNN`: the goal from the spec, branch, base and head, a diff summary (`--diff` for the full patch), every review round with its findings, the verdicts, the backlog count, the spend, the `Risk:` block, the decision if there is one (`auto_merged by factory` for an automatic merge), and the commands to inspect the branch by hand. The `Risk:` block shows the final level; `Rules: <level>` with each hit as `H1 <reason>: <files>`; `Model: <level>` with its reasons, or why it did not run (for a failed classifier, the step failure); and `Gate: success` or `action_required: <blockers in words>`. A milestone 3 task with no classification shows `Risk: not classified yet`.
- `apptoria approve T-NNNN [--comments "..."]`: prints `Risk: <level>` first. When the default branch moved since the review (other than in `brain/`) and the sync is on, it does not merge the old head: it answers `syncing`, the change is synced and verified, and it merges under this approval when no builder was needed and the risk is not higher; otherwise it comes back to `human_review` (see [Syncing at merge time](#syncing-at-merge-time)). In every other case: The latest verdict must be `approve` for the current branch tip and the worktree must be clean. It writes the decision with the risk, merges the task branch into the product's local default branch with a merge commit `Merge: <title>` (in the main working tree when the default branch is checked out there and has no modified tracked files, otherwise in a temporary worktree), removes the task worktree, deletes the merged task branch, and finishes the task. An Operator approval merges at any level, high included. Product git hooks are disabled for this merge. A conflict, a moved branch, or modified files refuse the merge: the task stays at `human_review` with the reason in its note, nothing changed, exit 2. Nothing is ever pushed. A task at `risk` that was never classified (milestone 3) is classified by the rules alone first, so the record always names a risk.
- `apptoria reject T-NNNN --comments "..."` (or `--comments-file`): writes the decision and a verdict for the next round by `operator`, with one change per paragraph of the comments, and starts a fresh approval cycle (`cycleBase`). The builder runs the fix unit `R<N+1>`, then every applicable reviewer runs fresh and the approver sees the Operator's verdict among the previous ones. To discard the work instead, use `apptoria cancel`.

### Accepting findings

`apptoria accept T-NNNN [<findingId>...] --reason "<text>"` (or `--reason-file`, milestone 8) is free: it calls no model. It works while the task is `blocked` or waits at `human_review`.

- Without ids it lists the findings of the latest review round: id, severity, reviewer, one line, and whether each is accepted. Exit 0.
- With ids it writes one record per finding to `05-approve/operator-accepted.json` (`findingId`, `reason`, `acceptedAt`, `acceptedBy`, `round`, `headSha`, and the finding's reviewer, severity, title, file, and category) and an event `operator.accepted_finding`. An id that is not in the latest round, or a critical security finding, is refused with nothing written (exit 2); for a critical security finding, use `reject --comments` or fix the code.
- An accepted finding is closed for the rest of the task. The approver gets it under "accepted by the Operator" and may not ask for it; a later finding with the same reviewer and file and the same category or title counts as accepted too. Code enforces it: after the approver answers, changes for accepted findings are removed, and with no change left the verdict becomes `approve` by `rule`, with the reason in its reasoning (the approver's own answer stays in `verdict-N.approver.json`). A fix round sends the builder only the changes that are not accepted.
- `apptoria status T-NNNN` and `apptoria review T-NNNN` list the accepted findings with their reasons.
- An accepted finding is not a waiver of the approver, so it does not count as one for the risk rules (M7) and does not raise the risk. It does stop the automatic merge: a task with an accepted finding always waits for `apptoria approve`, at any risk level (see [Risk classification](#risk-classification)).

### A fix round with nothing to change

A fix unit normally fails verification without a new commit (`No commit since this increment started`). It passes with no commit when every change its verdict asked for is covered by a finding the Operator accepted, or by an Operator instruction recorded after that verdict (`resume --instructions` once the verdict exists). The CI report then says `noChange: true` and `noChangeReason`. When every change is accepted, the builder is not called at all. In every other case the check stays.

`apptoria approve` and the factory's automatic merge go through one merge function, which checks the gate first: the factory merges only a head whose `risk-gate` check passed, and the Operator's approval is recorded for the exact head it merges.

## When the plan needs human approval

By rule (code, not model):

- `kind = new_project` (in phase 2 the Operator confirms the plan with the Client before approving it; it's what the Client signs off on per the business plan).
- The spec changes the data model, authentication, or payments. Only areas the change touches count: an analysis point marks its areas `touches` or `excludes` (`areaEffect`, milestone 8), and a point that says "no users and no payments" adds nothing. A sensitive area the plan declares with no touching point and no affected file in it is dropped, with a note in the plan record (`droppedSensitiveAreas` in `01-spec/spec.json` and a line in `01-spec/output.md`). The path patterns still apply to `affectedFiles`.
- The spec contradicts an accepted brain decision.
- The task comes from someone other than the Operator (phase 3, self-service).
- The analysis ended with unanswered assumptions on medium- or high-risk points.

In all other cases the spec is saved with the task and shown in `apptoria status`, and the build continues without waiting.

## Risk classification

The final level is the **maximum** of the rules and the model. The model can raise the risk, never lower it.

**Code rules (`core/src/risk-rules.ts`):** pure code over the diff, the spec, the verdict, and the product's critical paths, run before any model. Every rule that matches adds one hit with its id, a sentence, and the first matching files; the level is the highest hit, `low` with no hit. Paths are compared with forward slashes and without case.

| Rule | High risk if... |
|---|---|
| H1 | The change touches database migrations or the data schema (`migrations/`, `.sql`, `.prisma`, ORM configs, `schema.rb`, `models.py`, ...) |
| H2 | Authentication, authorization, or sessions (login, signup, roles, guards, `middleware`, ...) |
| H3 | Payments or invoicing (Stripe, PayPal, Mercado Pago, `pagos`, `factura`, ...) |
| H4 | Infrastructure, CI/CD, environment, hooks, or registries (`.github/`, Dockerfiles, compose files, Terraform, `.env*`, `.husky/`, `.npmrc`, ...) |
| H5 | `brain/decisions/`, `brain/security.md`, or `brain/factory.json` of the product |
| H6 | A code or test file was deleted |
| H7 | A path the product lists as critical (`brain/factory.json` `risk.critical`, read at the task's base commit) |
| H8 | The `scripts` of an existing `package.json` changed, or a changed `package.json` cannot be read (a `package.json` the change creates is not H8; its dependencies are still M3) |
| S1 | The spec declares a sensitive area (data model, authentication, payments) |
| F1 | The diff has no files |
| F2 | The rules failed, or the product's `brain/factory.json` cannot be read |

| Rule | Medium risk if... |
|---|---|
| M1 | More than `risk.mediumLines` (400) changed lines, not counting lock, binary, and test files |
| M2 | More than `risk.mediumFiles` (15) files |
| M3 | Dependencies changed (a lock file, the dependency keys of a `package.json`, `requirements*.txt`, `go.mod`, ...) |
| M4 | A public API changed (routes, controllers, handlers, OpenAPI, GraphQL, protobuf) |
| M5 | Any file that is not low-eligible (below): "any other backend file", written as an allowlist so an unknown file type is never low |
| M6 | An added line of a low-eligible file other than a test reaches data, the network, or the server: `use server`, `process.env`, SQL, `dangerouslySetInnerHTML`, `eval`, `fs` or `child_process`, `fetch`, cookies or storage, `<script>` |
| M7 | The approving verdict waived a finding (a finding the Operator accepted with `apptoria accept` is not a waiver and does not count) |

Low-eligible files: copy and docs (`.md`, `.mdx`, `.txt`, and `.json`, `.yaml`, `.po` under a `locales/`, `i18n/`, `messages/` or similar folder), styles, UI markup and components (`.tsx`, `.jsx`, `.vue`, `.svelte`, `.astro`, `.html`), `.ts` and `.js` under `components/`, `ui/`, `styles/`, `public/`, or similar, assets, and tests that were added or changed. A change made only of such files, with no content marker, under the size limits, with no waived finding and no declared sensitive area, is low by the rules: it merges on its own, like the green button example in the video. False positives only raise the level. Milestone 8 (rules version 2) made three rules more precise: test files do not count toward M1 and never trigger M6, and a new `package.json` is not H8. Every `risk.json` records the rules version that judged it.

**Model (`riskClassifier`, Opus 5.5 by default):** reads the spec, the file list, the product's critical paths, and the patch (cut at `risk.maxPatchChars`, 100,000 characters, on a file boundary) and answers `low | medium | high` with one to eight reasons in JSON. It has no tools and does not see the rules' result. It catches what paths miss, for example a new SQL query inside a component. It is not called when the rules already say high (`risk.skipModelWhenRulesHigh`). One run per approved head, under its machine cap ($0.25), the task budget, and the daily cap; at the daily cap the task waits at `risk` until midnight and can be approved by hand meanwhile. A failure, a refusal, or no budget left counts as high.

**Enforcement (phase 1, local):** only the orchestrator merges into a product's local default branch, through one function that checks the gate first. The factory merges on its own only when the `risk-gate` check of the head passed: low risk or a bounded medium risk, the branch up to date with the default branch (the default branch tip is an ancestor of the task head, so the tree that lands is the tree that was verified), automatic merge on, and no finding accepted by the Operator. A change whose default branch moved is synced first and its synced head gets a check of its own (milestone 7); `base_moved` remains only for a change that could not be synced (the sync off, the limit reached). Every other change waits for `apptoria approve`. A decision record of an automatic merge with any level but low, or medium marked as bounded, does not even parse.

**Bounded medium (milestone 8, decision 0027).** A medium risk merges on its own when all of these hold, checked by code in the order given; the first that fails is recorded in the check (`boundedMedium: { eligible, failed, detail }`) and named in the note and in `apptoria status` (`Risk gate: action_required: the change is medium risk, 2 review rounds`):

1. The rules and the model are both at most medium.
2. The review was clean in the first round: round 1, approved by the approver or by rule, no finding of severity high or critical in any review of that round, nothing waived. An approval a sync carried with no builder counts as the round it was carried from.
3. No finding was accepted by the Operator in the task.
4. Verification passed on the head being merged, with the test command run and passing.
5. No M3 (dependencies) or M5 hit, and no H1 to H8, S1, F1, or F2.
6. No new page or API route: no added `page.*` or `route.*` under an `app/` folder, and no added file under a `pages/` folder, unless its folder already existed.
7. Fewer than 400 changed lines outside tests (the M1 count, with a fixed limit).
8. The branch is up to date with the default branch and the task did not ask for manual merge (`--no-auto-merge`).
9. The task kind is not `new_project`.

`risk.boundedMediumAutoMerge: false` in the factory config turns it off; every medium change then waits for the Operator. A task with a finding the Operator accepted never merges on its own, at any level: its check has the blocker `operator_accepted` (`a review finding was accepted without a change`), and `apptoria review` lists the accepted findings for the approval. Agents cannot merge or push (the guard denies `git merge`, `--no-verify`, and every path under `.git`).

Automatic merge is on for a task only when all four agree: `risk.autoMerge` in the factory config (default `true`), the environment (`APPTORIA_AUTO_MERGE=off` turns it off for a session), the product (`brain/factory.json` `risk.autoMerge: false`), and the task (`apptoria task ... --no-auto-merge`).

**Merge hooks in the product repo:** the factory installs two hooks in each product's git folder the first time a task gets a worktree (or with `apptoria hooks install`). They hold no state; they ask the factory (`apptoria gate`), which answers from its own records:

- `pre-merge-commit` refuses a hand merge into the default branch that brings in a `factory/` task branch without a passing check or an Operator approval of that head, and prints what to run (`review`, `approve`, `git merge --abort`).
- `post-merge` warns after a fast-forward of an uncleared task branch (git runs no hook before a fast-forward), shows `git reset --hard ORIG_HEAD` to undo it, and adds a notice.
- They answer only for merges into the default branch that bring in a factory branch; any other merge is silent.

What they do not cover: a fast-forward is only warned about; `git commit` after a refused merge, `--no-verify`, `--squash`, `rebase`, `cherry-pick`, `reset`, and `branch -f` are not checked. The first two are the Operator overriding on purpose, and the refusal message says so. The hooks guard against a slip by the one person who can merge, not against an attacker; the boundary against agents is the guard and the single merge path. Factory-run git keeps hooks off and checks the gate in process. When the Operator merges an uncleared task by hand anyway, the task still goes through classification and `apptoria approve` records the decision with `already_merged`. Day-to-day use (status, install, foreign hooks, a moved factory folder) is in [operations.md](operations.md#8-automatic-merge-and-the-merge-hooks).

**Enforcement (phase 2+, on GitHub):** the same result is posted as the required `risk-gate` check on the PR, and branch protection plus CODEOWNERS require the Operator's approval for medium or high risk.

## Loops and limits

| Loop | Limit | When exceeded |
|---|---|---|
| Builder vs. CI | 3 attempts | `blocked`, with the last error |
| Builder vs. approver | 3 rounds | `blocked`, with the pending findings |
| Task budget | `budgetUsd` (by kind: feature $8, bugfix and chore $5, new product $25) | `blocked` before a step whose reserve does not fit, with the `apptoria resume T-NNNN --add-budget <usd>` command; a step cut by the engine keeps its commits |
| Total duration | 5 h by default (configurable) | `blocked` |
| Factory spend per day | `limits.dailyBudgetUsd` ($30; `APPTORIA_DAILY_BUDGET_USD` overrides, `0` or `off` disables) | The task waits until local midnight, not blocked; a soft cap (steps in flight finish) |
| Worker crashes in a row | `runner.maxAbandons` (2) | `blocked`, with the last log line |
| Waiting for answers | reminder after `limits.answerReminderDays` (7), block after `answerBlockDays` (14) | A notice, then `blocked` |
| Syncs with a moved default branch | `sync.maxPerTask` (3) per task | `human_review` with `base_moved`; the Operator's `approve` syncs once more |
| New plans after a wait | `turns.maxReplans` (1) per task | `blocked`, with the reasons the plan no longer fits |
| Waiting for a turn behind a task that waits for the Operator | `turns.staleNoticeHours` (24) | One notice a day; the task keeps waiting until the Operator decides or skips the turn |

A blocked task is never silently dropped: it stays in `apptoria status` with what happened and what it needs, and the terminal notifies the Operator.

## Audit log

Every machine writes to `runs/<task-id>/`, in the factory's local data folder (`.apptoria/runs/` inside the factory folder) in phase 1, never inside the product repo:

```
runs/T-0042/
  task.json
  00-analysis/    round-N/{analysis,questionnaire.internal,questionnaire,answers}.json
                  plan.internal.md  plan.md  approval.json
  01-spec/        input.json  output.md   meta.json
  02-build/       input.json  build-report.json  transcript.jsonl  meta.json
  03-verify/      ci-report.json
  04-review/      round-N/{security,ux,ui,code}/review.json  screenshots/
  05-approve/     verdict-N.json (one per round: verdict-1.json, verdict-2.json)
  06-risk/        risk.json
  previews/       P1/{preview.json, what-to-test.md, feedback.json} (milestone 6, below)
  events.jsonl    one event per state transition
```

`meta.json` stores model, prompt version, input and output tokens, cached tokens, cost in USD, duration, and result. With this we can answer "why was this done" and "how much did it cost" for any task.

Refinements in milestone 1, all additive:

```
runs/T-0042/
  run.json  cost.json  manifest.jsonl  .lock     resume cursor, cost summary, artifact list with audience, task lock
  intake/            input.json  output.json  meta.json
  00-analysis/round-N/  input.json  meta.json  [meta.attempt-K.json]  transcript.jsonl
  00-analysis/       approvals.jsonl           one line per plan decision
  01-spec/           spec.json  transcript.jsonl
  02-build/<Ik>-a<n>/  input.json  build-report.json  transcript.jsonl  meta.json
  03-verify/<Ik>-a<n>/ ci-report.json  lint.log  types.log  test.log  install.log
```

- Builds and verifications get one folder per increment and attempt (`I1-a1`, `I1-a2`, ...).
- `meta.json` holds the final attempt of a step; earlier attempts are `meta.attempt-K.json`. Total spend is the sum over every meta file.
- `cost.json` keeps the Supervisor's cost on its own line.
- `manifest.jsonl` records the `audience` (`internal` or `client`) of every file, Markdown included. Only `questionnaire.json` and `plan.md` are client files, and they are written only through the leak filter.
- Lifecycle state stays in SQLite; `run.json` is the resume cursor for `apptoria resume`.
- Task worktrees live in `<APPTORIA_HOME>/worktrees/`, outside every product repo.

Additions in milestone 2, all `internal`:

```
runs/T-0042/
  02-build/R1-a1/            fix unit for verdict round 1 (same files as an increment attempt)
  03-verify/R1-a1/
  04-review/round-N/
    input.json               review bundle: diff summary, CI reports, UI detection, previous findings
    diff.patch
    screenshots/             capture.json  home-desktop.png  home-mobile.png ...
    security/  ux/  ui/  code/    each: input.json  review.json  meta.json  [meta.attempt-K.json]  transcript.jsonl
  05-approve/
    round-N/scope/           input.json  meta.json  transcript.jsonl   (only when findings were flagged)
    round-N/scope-ruling.json
    round-N/                 input.json  meta.json  transcript.jsonl   (approver; absent for a rule verdict)
    verdict-N.json
  backlog.jsonl              out-of-scope findings, one per line
```

Additions in milestone 8, all `internal`:

```
runs/T-0042/
  operator-instructions.jsonl   every resume --instructions, with its date and the newest verdict round then
  05-approve/
    operator-accepted.json      findings the Operator accepted (apptoria accept)
    verdict-N.approver.json     the approver's verdict before accepted findings settled it
  04-review/round-N/screenshots/capture.json   adds headSha, targets (the pages used), missed, baseUrl, notes
  03-verify/<increment>-a<n>/ci-report.json      adds noChange and noChangeReason
```

- `01-spec/spec.json` gains `captures` (`route`, `viewport` desktop, mobile, or both, optional `note`; default `[]`), and an acceptance criterion gains an optional `route`. A criterion checked by `screenshot` must name a route that is in `captures`; the plan validator returns a problem to the supervisor otherwise (add the route, or check the criterion by `test`). A state that needs interaction cannot be captured and is checked by test.
- A plan path may name Next.js route folders: a segment that is exactly `[name]`, `[...name]`, or `[[...name]]` (letters, digits, `_`, `-`) is a literal folder name. `*`, `?`, `{`, and any other `[` are still refused.
- Screenshot files are named `<page>-<viewport>.png`, where the page name of a route is made of lower case letters, digits, and `-` only (`/orders/42` is `orders-42`, `/` is `home`). `capture.json` is reused only for the same pages and the same head.

- Fix units are named `R<round>` after the verdict they answer and go through the same build and verify loop as increments.
- `run.json` gains `reviewRound`, `fixRound`, and `lastFailure` (the last failed step, its cause, and how many times it failed in a row).
- `meta.json` gains the provider, the failure cause, and the refused tool calls.
- `apptoria status` is read from the live records (milestone 8). A task blocked by its budget shows the exact `resume T-NNNN --add-budget <usd>` command as its first hint. A clarification question is shown in full, wrapped onto further lines. The brain part of a merged task's note counts only entries that still wait for approval, and is dropped when none does. A task waiting for its turn shows one line, built by one function for `status`, `turn`, and the board: `Waits for its turn behind T-0041 (reviewing) for src/cart.ts`. Every time is local time in one format, `YYYY-MM-DD HH:MM`.
- **Display title (milestone 8).** When the Operator approves a plan (or the plan goes on without a review), the task's display title becomes the plan's goal, with whitespace collapsed and cut to 200 characters. The task title stays as typed. `status`, `review`, and notices show the display title; `apptoria status T-NNNN` also shows `Task title: <as typed>`. The event `Title shown from the plan: ...` records the change. No display title is set when the goal says the same as the title.
- `apptoria status T-NNNN` shows the review round, each review's finding counts by severity, the last verdict, the backlog count, the refused tool calls per step, and the last failure.

Additions in milestone 3, all `internal`:

```
runs/T-0042/
  .lock                      {"pid":1234,"createdAt":"..."} (a bare pid from older builds still parses)
  05-approve/verdict-N.json  also written by the Operator: decidedBy "operator", decision "changes_requested"
  06-risk/
    decision.json            the latest Operator decision
    decisions.jsonl          every decision, one per line
```

- `decision.json` (`OperatorDecisionSchema`): `{ schemaVersion: 1, taskId, decision: "approved" | "changes_requested", decidedBy, role: "operator", decidedAt, headSha, comments?, risk: null, merge?: { baseBranch, mergeSha, strategy: "merge_commit" } }`. `risk` is filled by milestone 4.
- `run.json` gains `cycleBase`: the round the current approval cycle started after, so the round limit counts from the Operator's last rejection or instructions.
- The database gains leases and their history, runner rows, the spend ledger (`apptoria cost`, rebuilt from the meta files with `apptoria cost --rebuild`), and publications. The meta files stay the truth for spend.
- The runner's own logs live outside the run folders, in `<APPTORIA_HOME>/runner/` (see [operations.md](operations.md#2-logs-and-notices)).

Additions in milestone 4, all `internal`:

```
runs/T-0042/06-risk/
  round-N/input.json         what the rules and the model saw: head, base, files, stats, the product's critical list
  round-N/meta.json [meta.attempt-K.json]  transcript.jsonl    the classifier step; absent when the model was not called
  risk.json                  the latest classification: rules with their hits, the model's answer or why it did not run, final
  risks.jsonl                every classification, one per line
  risk-gate.json             the latest risk-gate check: head, conclusion, risk, blockers, a client-safe title and summary
  decision.json  decisions.jsonl   now also the factory's automatic merge (decision auto_merged, role factory)
```

- `N` is the review round the classification follows. A reject and a new approval classify the new head again; an unchanged head is never classified twice.
- `decision.json` (`MergeDecisionSchema`, alias `OperatorDecisionSchema`): `decision` is `approved`, `changes_requested`, or `auto_merged`; `role` is `operator` or `factory`; `risk` is `{ final, rules, model, modelStatus, gate }` (null only in milestone 3 records).
- `risk-gate.json` has the fields of a GitHub check run (name `risk-gate`, head, status, conclusion, title, summary), so phase 2 posts the same record on the pull request. Its title and summary never contain rule ids, model reasons, paths, or machine names.
- `run.json` gains `autoMerge: false` for a task created with `--no-auto-merge`.
- Written outside the run folders: the two hook files in each product's `<git common dir>/hooks/`.

Additions in milestone 5, all `internal`:

```
runs/T-0042/
  failures.jsonl             one failure record per line (kind, step, machine, cause, refused tools, signature, class, rule)
  07-learning/
    input.json               what the brain writer saw: the request, answers, review findings, the patch (30,000 characters), failure records, related entries
    round-1/meta.json [meta.attempt-K.json]  transcript.jsonl    absent when the model was not called
    learning.json            the outcome of the step: status, signals, note
    proposal.json            every proposed entry with its level, status, evidence, and, once applied, path and commits
    brain-gate.json          the latest brain-gate check (head, conclusion, blockers, files)
    decision.json  decisions.jsonl   who applied, rejected, or reverted which entries (auto_applied by the factory, approved, rejected, reverted)
```

- `learning.json` statuses: `off`, `nothing_to_learn`, `nothing_new`, `proposed`, `skipped_budget`, `skipped_pending_limit`, `failed`.
- Entry statuses: `pending_approval`, `pending_apply`, `applied`, `rejected`, `duplicate`, `reverted`.
- The database gains three tables: failure records, an index of proposed entries, and the intake ledger (`--rebuild` on `apptoria brain list` and `apptoria failures` rescans the run folders into the first two).
- Written outside the run folders: brain commits in the product repo, factory-wide lessons under `<APPTORIA_HOME>/learned/brain/` (moved to `learned/removed/` on revert), brain locks under `<APPTORIA_HOME>/locks/`, and defect reports under `<APPTORIA_HOME>/reports/` on demand.

Additions in milestone 6:

```
runs/T-0042/
  previews/
    request.json  request.used.json      a --now request, and the one already taken (internal)
    P1/preview.json                      the preview record: commit, increment, status, URL, checks, note source (internal)
    P1/what-to-test.md                   the note (client: written through the leak filter)
    P1/note/input.json meta.json [meta.attempt-K.json] transcript.jsonl   the previewNote step; absent when code wrote the note
    P1/feedback.json                     feedback entries, written only by the CLI (internal)
    P1/history.jsonl  P1/server.log      status changes and the app's output, written by the runner (internal)
    feedback-pending.txt                 late feedback, written by apptoria review for reject --comments-file (internal)
  01-spec/spec.v<N>.json                 the spec of plan version N, copied before feedback replaces it
```

- `run.json` gains `feedbackResume`, `consumedFeedback`, and `previewCounted` (the task was counted for `every_n_tasks`).
- The database gains the `previews` table: one row per preview with its live status, desired status, port, process id, and runner. The worker, the runner, and the CLI share it; `preview.json` is the audit copy.
- Written outside the run folders: preview worktrees under `<APPTORIA_HOME>/worktrees/<tenant>/<project>/T-NNNN-Pn` and their entries in the product's `.git/worktrees`.

Additions in milestone 7, all `internal`:

```
runs/T-0042/
  01-spec/claim.json                    the claim made from the plan: entries, what was dropped and why, the shared files used
  01-spec/turn.json                     the build start: waited or not, behind whom, the plan's and the start commit, changed files, reasons the plan no longer fits, the note's size
  01-spec/turn-note.md                  what changed in the plan's files since the plan, for the builder
  06-risk/sync/round-<R>/sync.json      one sync: kind, status, reviewed head, default branch tip, synced head, common and shared files, conflicts, reason, install, builder
  06-risk/sync/round-<R>/combine.json   per shared file: rule, result, added keys or the refusal
  06-risk/sync/round-<R>/install.log    output of the regeneration or install after the sync
  06-risk/risk-gates.jsonl              every risk-gate check, one per line (risk-gate.json stays the latest)
  02-build/R<R>-a1/build-report.json    written by code for a sync round with no builder run
  05-approve/verdict-<R>.json           the sync round, decidedBy "factory"; verdict-<R+1>.json the carried approval, decidedBy "rule"
```

- `<R>` is the verdict round the sync opened. `run.json` gains `syncCount`, `replanCount`, and `pendingApproval`; `decision.json` gains `carriedFromHeadSha`; the review bundle of a round after an integration gains `scope`.
- `events.jsonl` gains `turn` events (`waiting`, `holding`, `skipped`, `overlap`, with the tasks ahead and the common paths), so the line can be rebuilt from the run folders. Sync steps are notice events of the `risk` step.
- The database gains the `file_claims` table (migration 7): one row per task with its place in line (`seq`), status (`waiting`, `holding`, `released`), entries, and who skipped its turn. The row is the truth; `claim.json` is the audit copy.
- Written outside the run folders: merge commits on task branches (the sync and the builder's integration) and the merge lock under `<APPTORIA_HOME>/locks/`.

In phase 1 the folder stays on the Operator's machine and is included in `apptoria backup`; `apptoria cost T-NNNN` prints the cost summary. In phase 2 the events go to Postgres for the dashboard.
