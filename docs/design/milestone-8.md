# Milestone 8 design: corrections from the first real trial

Status: approved by the Operator on 2026-12-09 (six decision cards plus the preview cadence rule).

The first real trial built one product (an inventory and shipment tracker) in six tasks: about
$69, five tasks merged, one task blocked with no way out. The minimal factory works end to end
but fails four of its own exit criteria: 70 percent of tasks without intervention, cost per task,
zero factory leaks in the product, and no dead ends. This milestone fixes what the trial found.
It adds no new machine and no new dependency.

The work is 35 numbered items in five work packages. Item numbers match the list the Operator
approved. Each item says what happens today, what must happen, and where the code lives. "Verify"
marks a fact the implementer must confirm in the code before changing it.

## 0. Rules for every package

- No new runtime or dev dependency. No install step. Node built-ins and what the workspace has.
- Everything must run on Windows and Linux (CI runs both). Paths, line endings, process kill.
- Schemas change additively: a new field has a default so files written by earlier milestones
  still parse. Wire schemas (what a model returns) stay strict objects; when a wire schema gains
  a field, the prompt and the fake engine fixtures change in the same commit.
- Every rule in this document has unit tests. Handlers get tests with the fake engine.
- Text in the repository is US English, without em dashes, and says "Operator".
  `node scripts/check-text.mjs` must pass.
- `pnpm build`, `pnpm test`, and `pnpm lint` pass at the end of each package. After a failure,
  rerun only what failed.
- Risk rules only get more precise. Nothing here lets a change that touches a sensitive area,
  dependencies, or a critical path merge without the Operator.
- When a rule in `packages/core/src/risk-rules.ts` changes, `RISK_RULES_VERSION` goes up by one
  (once for the milestone).
- User-facing docs change with the behavior: `docs/operations.md`, `docs/previews.md`,
  `docs/task-lifecycle.md`, `docs/intake-questionnaire.md`, and `docs/build-plan.md`
  (milestone 8 entry).

## 1. Package 1: no dead ends

### Item 1. Screenshots follow the plan

Today `screenshotsFor` in `packages/orchestrator/src/handlers/reviewing.ts` captures
`brain/factory.json` `ui.pages` (the web template lists only `/`) at the viewports fixed in
`packages/adapters/src/playwright-capturer.ts`.

Change:

- `SpecSchema` (`packages/core/src/spec.ts`) gains `captures`, default `[]`:
  `{ route: string, viewport: "desktop" | "mobile" | "both" (default "both"), note?: string }`.
  `route` starts with `/`, has no host, no `..`, at most 200 characters. Verify the viewport
  names the capturer uses and reuse them.
- `MAX_CAPTURES_PER_ROUND = 8` counts images, not routes (`both` counts 2). `validateSpec`
  refuses a plan over the limit and names the limit.
- `screenshotsFor` captures the spec's list when it is not empty, else `ui.pages`, else `/`.
  The capture record (`capture.json`) stores the list it used; a record is reused only when its
  list equals the current one and the head is the same.
- File names stay `<page>-<viewport>.png`. Verify how a route becomes a file name and make it
  safe for nested routes and for Windows (no `/`, `\`, `:`, `?`, `*`, `[`, `]`).
- A route that fails to load (non-2xx, timeout) is recorded with its reason and given to the
  reviewers as "not captured: reason". It never fails the step.
- The plan prompt (`packages/machines/src/supervisor`) explains `captures`: list the routes a
  reviewer must see to judge this task; concrete paths only (a dynamic route needs a real id the
  seed data has, or it is not listed).

### Item 2. No screenshot criterion that cannot be captured

`AcceptanceCriterionSchema` gains optional `route`. `validateSpec` adds: a criterion with
`checkedBy: "screenshot"` must name a `route` that is in `captures`. The problem text tells the
supervisor the two ways out: add the route to `captures`, or check the criterion by `test`.
States that need interaction (an open dialog, a sorted column) cannot be captured, and the prompt
says so: check them by test. The plan validator (`packages/machines/src/supervisor/validate.ts`)
returns these problems to the supervisor in the existing retry, so a bad plan is fixed in the
same step and never reaches the Operator.

### Item 3. Operator instructions reach reviewers and approver

Today `operatorInstructions` (`resume --instructions`) is read only by the builder prompt
(verify: `packages/core/src/audit.ts`, `packages/machines/src/builder/prompt.ts`,
`packages/orchestrator/src/orchestrator.ts`, `handlers/building.ts`).

Change: the reviewer prompts and the approver prompt receive a block "Operator decisions" with
every instruction recorded for the task, oldest first, each with its date. The prompts say: an
Operator decision is final for this task; do not raise a finding that only disagrees with it;
raise a finding when the code does not do what the decision says, or for a security problem the
decision does not mention. The block is internal and goes through the leak filter rules that
already apply to prompts.

Also in this item: the builder's fix prompt lists findings of severity `low` and `info` in a
short "also noted" section (id, file, one line) when the verdict asked for changes, so the
builder can see what the reviewers saw. They stay non-blocking.

### Item 4. `apptoria accept`

New command: `apptoria accept T-NNNN <findingId> [<findingId>...] --reason "<text>"`.

- Valid when the task is `blocked` or waits for the Operator in review, and the finding id
  exists in the latest review round. Without ids it lists the open findings (id, severity,
  reviewer, one line) and exits.
- Writes one record per finding to `runs/T-NNNN/05-approve/operator-accepted.json` (array of
  `{ findingId, reason, acceptedAt, acceptedBy, round, headSha }`, schema in
  `packages/core/src/verdict.ts`) and an audit event `operator.accepted_finding`.
- An accepted finding is closed for the rest of the task: the approver receives it as
  "accepted by the Operator" and must not request a change for it; when a later round raises a
  finding with the same reviewer, file, and rule or title, the approver is told it was accepted.
  Code enforces it: after the approver answers, changes whose `findingId` is accepted are
  removed; if no change remains the decision becomes `approve` with `decidedBy: "rule"`
  recorded in the reasoning.
- When every blocking finding of the current verdict is accepted, `accept` moves the task
  forward the same way `resume` does (verify the resume path) with no model call when the
  approver has nothing left to decide.
- `status` and `review` show accepted findings with the reason.
- Critical findings from the security reviewer cannot be accepted with this command; the
  message says to use `reject` with comments or fix the code. (They stay the Operator's call at
  merge approval, which already exists.)

### Item 5. A fix round with nothing to change

Today `handlers/verifying.ts` fails a fix unit with "No commit since this increment started".
Change: a fix unit with no new commit passes verification when every change the verdict asked
for is covered by an accepted finding (item 4) or by an Operator decision (item 3) recorded
after that verdict. The verification record says `noChange: true` and why. In every other case
the check stays.

### Item 6. Bracket routes in the plan

`normalizePlanPath` (`packages/core/src/turns.ts`) refuses any path matching `/[*?[{]/`. Next.js
uses `[id]`, `[...slug]`, `[[...slug]]`, and `(group)` in real folder names.

Change: a segment that is exactly `[name]`, `[...name]`, or `[[...name]]` (name of letters,
digits, `_`, `-`) is a literal segment. `*`, `?`, `{`, and any other use of `[` stay refused.
Verify every consumer that treats a claim entry or an affected file as a glob (`matchGlob` in
`packages/core/src/glob.ts`, scope checks in `packages/core/src/scope.ts`, the turn claims) and
make them compare such paths literally.

### Item 7. A free port for screenshots

Verify where the capture server gets its port (the product's `ui.start` and `ui.url`, port
3000 in the template). Change: the capture step asks the OS for a free port (listen on port 0,
read it, close), passes it as `PORT` to the start command, and rewrites the base URL with it.
When the product's start command ignores `PORT`, the old URL is used and the record says so.
Preview ports (4300 to 4399) are never used for captures.

## 2. Package 2: fewer interventions

### Item 8. Sensitive areas only when touched

Today `planApprovalReasons` (`packages/orchestrator/src/approval-rules.ts`) adds a reason for
every `analysis.points[].areas` entry in `data_model`, `auth`, `payments`, and the plan copies
them to `spec.sensitiveAreas`, which is rule S1 (high). A point that says "no users and no
payments" lists the areas it excludes.

Change: `AnalysisPointSchema` gains `areaEffect: "touches" | "excludes"` (stored default
`touches`; required on the wire). The analysis prompt defines it: `excludes` when the point
states the task does not change that area. `planApprovalReasons` counts only `touches` points.
The plan prompt says `sensitiveAreas` lists only areas the change touches, and the plan
validator drops (with a note in the plan record) a sensitive area no `touches` point and no
affected file supports. The path rules (`SENSITIVE_PATH_PATTERNS`, H1 to H3) are unchanged, so a
change that really edits auth or payment files is still high.

### Item 9. Size without tests

In `assessRiskByRules`: M1 (changed lines over `thresholds.mediumLines`) counts only files that
are not test files (`isTestPath`). M2 (file count) is unchanged. M6 (a UI, copy, or test file
gains code that reaches data, the network, or the server) no longer applies to test files.
Deleting a test file stays H6.

### Item 10. Scripts of a new package.json

H8 "The change edits package.json scripts" does not fire when the manifest did not exist before
(`before` undefined and the file status is `added`). The unparsable case stays H8. M3
(dependencies) still fires, so a new project stays at least medium.

### Item 11. PREVIEW.md is a shared file

Verify how `packages/core/src/shared-files.ts` declares shared files and merge strategies, and
what `brain/factory.json` of the web template lists. Change: `PREVIEW.md` is shared with an
append strategy (union of sections by heading) in the web template and in the built-in defaults
for products that have a `PREVIEW.md` at the root and do not list it. Shared files take no turn.
`docs/operations.md` gets one paragraph on adding it to an existing product.

### Item 12. Refresh the plan when the base moved

When a task takes its turn and the base branch has commits the plan was not written against
(verify what the turn handler records as the plan's base), the factory runs one bounded
"refresh" call of the supervisor before building: input is the current spec, the list of files
changed on the base since the plan, and the project map (item 19). It may edit `affectedFiles`,
`captures`, increment descriptions, and criterion `route`; it may not change scope, criteria
texts, or the increment list (checked with `specScopeChanged`; a refresh that changes scope is
discarded and the old plan is used, with a warning event). No Operator approval. Budget class
"refresh" in item 15. No refresh when none of the changed base files is under a path the plan
names.

### Item 13. Bounded medium auto merge

Decision 0027. Today only `low` merges without the Operator (decision 0022). Change: a `medium`
risk merges automatically when all of these hold, checked in code in the risk gate
(`packages/core/src/risk-gate.ts`, `handlers/risk.ts`, `handlers/automerge.ts`):

1. The model risk and the rule risk are both at most `medium`.
2. The review was clean in the first round: round is 1, the verdict is `approve`, no finding
   of severity `high` or `critical` in any review, nothing waived by the approver.
3. No Operator-accepted finding in the task (item 4).
4. Verification passed on the head being merged, with tests present and run.
5. No M3 hit (dependencies) and no M5 hit, and no path rule H1 to H8, S1, F1, F2.
6. No new public route: no added file that defines a page or API route (verify the route file
   patterns the UI detection uses; `app/**/page.*`, `app/**/route.*`, `pages/**` for the web
   stack) unless it is under a route folder that already existed.
7. Changed lines outside tests under 400 (the same count as M1, fixed here, not the threshold).
8. The branch is up to date with the base (no sync pending) and the task did not ask for
   manual merge.
9. The task kind is not `new_project`.

The gate records which condition failed first, and `status` shows it ("waits for you: medium
risk, 2 review rounds"). Config `risk.boundedMediumAutoMerge` (default `true`) turns it off.

### Item 14. Operator acceptance does not raise risk

M7 counts `waivedFindings` from the approving verdict. Findings accepted by the Operator
(item 4) are not waivers and do not count. They do disable auto merge (item 13, condition 3),
so the Operator still approves that merge, with the accepted findings listed.

## 3. Package 3: cost

### Item 15. A reserve per step

Today `checkLimits` (`packages/orchestrator/src/budget.ts`) lets a step start when at least
`MIN_STEP_BUDGET_USD` (0.01) is left; the engine then cuts the step and its work is discarded.

Change:

- `STEP_RESERVE_USD` in `budget.ts`: a typical cost per step class, from the trial:
  analysis 1.50, plan 2.00, light plan 0.60, refresh 0.40, build 3.00, fix 1.50, one reviewer
  0.35, approver 0.30, risk 0.20, learning 0.40, answer interpretation 0.05. Config
  `budget.stepReserveUsd` overrides per class.
- A step starts only when `remaining >= reserve`. Parallel reviewers reserve the sum of the
  reviewers that will run. Otherwise the task blocks before the step with reason
  `budget_reserve`, and the message carries the exact command:
  `apptoria resume T-NNNN --add-budget <reserve - remaining, rounded up to 0.50>`.
- The engine cap for a step is `remaining`, as today. When a step still hits the cap, what it
  already committed stays (verify what building keeps today) and the block message gives the
  same command.
- The daily cap gate is unchanged.

### Item 16. Resume keeps finished reviewers

`planReviewers` (`packages/orchestrator/src/review/rerun.ts`) already reuses a review with the
same round and head. Verify why a resumed review round reran all four (the round number or the
head changed on resume, or reviews are written only when all finish) and fix the cause: each
review is written as soon as its reviewer finishes, and a resume of the same head reuses it.

### Item 17. A reviewer runs only when its scope changed

From round 2, in `planReviewers`:

- `code` reruns when any non-test, non-doc file changed since its last review, or the previous
  verdict named one of its findings.
- `security` reruns when a file changed that matches a sensitive path pattern, a manifest or
  lock file, a server or API route file, config or env handling, or the previous verdict named
  one of its findings. A change limited to UI components, styles, copy, tests, or docs carries
  its review forward.
- `ux` and `ui` keep today's rule.
- A carried review is marked as today (`carried_forward`). At least one reviewer always runs in
  a round that has changes; when the rules carry all four, `code` runs.
- Round 1 always runs `security` and `code`.

### Item 18. Light analysis and plan for small tasks

A task of kind `bugfix` or `chore`, or a `feature` whose description is under 600 characters
with no attachment, in a product that already has code, takes the light path: one supervisor
call that returns the analysis points and the plan together (new wire schema that nests the
existing ones), with the project map (item 19) and without the broad repository exploration
instructions. The handlers write the same files as the full path (`analysis`, `spec`), so
everything downstream is unchanged.

The light path falls back to the full path, before any build, when the result has a question
for the requester, a `touches` point in a sensitive area, a brain contradiction, more than 3
increments, or more than 20 affected files (raised from 2 and 8 during the repeat trial: a small
UI feature named 13 files and the light answer was thrown away). Built after the repeat trial: a
question no longer throws the light answer away. The questions are asked from the light analysis,
and the answers go back to one more light call; only its plan falls back to the full plan step
when it is over the limits. `new_project` never takes it. Also built after the repeat trial (task T-0017):
a task with nothing to build closes by itself in `done` with the note "Nothing to change: <reason>"
(the analysis says the request is already satisfied, an answer picks an option marked as no work,
or the builder finished with no file changed on the task branch), with no review, risk gate, or
merge. And decision 0030 is built: `apptoria resume T-NNNN --reduce-scope "<text>"` makes the
approved plan of a stopped task smaller under rules checked in code (built parts frozen, the
others only dropped or shrunk, nothing added), with no new plan approval. Config
`supervisor.lightPath` (default `true`). The plan record says which path ran.

### Item 19. A project map made by code

New pure module in core plus a git-backed builder in the orchestrator: from the tracked files
at a commit, produce a text map of at most 6,000 characters: top folders with file counts, the
route tree (web stack: `app/` and `pages/`), files over 300 lines, test folders, package
scripts, and the shared files. No model call. Cached per commit in the run folder. It is added
to the prompts of the supervisor (analysis, plan, light, refresh), the builder, and the
reviewers, with one sentence: use it to find files instead of listing folders.

### Item 20. A bounded replan for preview feedback

Today preview feedback triggers a full plan step (`preview.ts` around the "keep refining"
prompt, `handlers/plan.ts`). Change: feedback first goes to a bounded "adjust" call: input is
the current spec, the built increments, and the comments; output is at most 2 new increments
with their criteria, or edits to increments not built yet. `frozenIncrementProblems` must stay
empty. When the adjust output says the feedback changes scope beyond that (flag
`needsFullReplan` with a reason) or fails validation twice, the full plan step runs as today.
Plan approval rules apply to the adjusted plan exactly as to a replanned one.

### Item 21. Format limits with a margin

Verify the validators that reject a model output for length (plan, analysis, review, verdict,
questionnaire, brain entries). Change: over-long strings and over-long arrays of notes are
trimmed to the limit with an event `output.trimmed` (field, original length), never rejected.
Structural errors (missing field, unknown enum, bad id) still reject. Hard limits that protect
other systems (task title 200, path 400) stay rejections where trimming would change meaning.

### Item 22. Keep the builder's good result

Cause found in the trial: the builder left a dev server running; the session woke up after the
final result, and the last message, not the result, was parsed (`invalid_output`, $3.12 lost).

Change (verify in the engine adapter under `packages/adapters` and `handlers/building.ts`): the
first structurally valid final result of a session is the result; later messages are recorded
but do not replace it. When the session ends, the factory kills the process tree the builder
started in the worktree (reuse the preview process-kill code; `taskkill /T /F` on Windows). The
builder prompt says: never leave a server running; start it, check, stop it.

### Item 23. Default budget by task kind

Decision 0028. `feature` 8, `bugfix` 5, `chore` 5, `new_project` 25, `brain` 2 (verify the
current default for brain tasks and keep it if lower). Config `budget.defaultByKind` overrides;
the old single default stays as the fallback for a kind that is not listed. `--budget` wins.
`apptoria task` prints the budget and where it came from.

## 4. Package 4: no factory traces in the product

### Item 24. Commit messages

The builder's own session adds a `Co-Authored-By` trailer. Change:

- The builder prompt says: no trailers, no mention of tools, agents, tasks, or the factory in
  commit messages.
- After each build or fix unit, before verification accepts it, code checks every new commit on
  the task branch: trailers `Co-Authored-By`, `Generated with`, `Claude-Session`, and any line
  matching the delivery rules (`DELIVERY_RULES` in `packages/core/src/delivery.ts`: task ids,
  factory words). Matching commits are rewritten by the factory on the task branch (the branch
  is local and unpublished; use plumbing or `git filter-branch`-free rewriting: recreate the
  commits with `git commit-tree` in order) with the lines removed. A message left empty becomes
  the increment title. Event `commit.cleaned` with the count.
- Merge commits the factory writes use a neutral message (verify what `handlers/merge.ts`
  writes today and remove task ids from it; the task id stays in the audit log).

### Item 25. Neutral author

Config `product.commitAuthor: { name, email }` in the factory config and optionally per product
in `brain/factory.json`. Default until the Operator sets it: the product repo's own git
identity; when there is none, name `Developer` and email `dev@localhost`. The factory passes it
as `GIT_AUTHOR_*` and `GIT_COMMITTER_*` to every git process that commits in a product
worktree (builder sessions, merges, sync commits, cleaned commits). The factory never writes
git config in the product repo for this. `apptoria doctor` (or `status`, verify which exists)
shows the author in use.

### Item 26. Task ids and factory words in product files

After each unit, code scans the added lines of the diff (not the whole repo) with the delivery
rules, in every file except `brain/`. Hits in test names, comments, `PREVIEW.md`, or docs make
the unit fail verification with a precise list (file, line, matched text) that goes back to the
builder as a fix instruction; this costs no reviewer round. The builder and reviewer prompts
state the rule. The word "factory" is common in code (factory functions): the rule for product
files is narrower than for messages: task ids `T-\d{3,}` and the name `apptoria` only.

### Item 27. The brain stays in the factory

Already true since milestone 3: `apptoria publish` delivers a tree without `brain/`
(`INTERNAL_DELIVERY_PATHS`). Left to do: `brain_search` (`packages/brain-mcp`,
`packages/core/src/brain-search.ts`) returns factory-layer entries to the builder, which then
quotes factory wording in product files. Change: the builder and the reviewers receive only
`project` layer entries; the supervisor and the learning machine keep both. Add a test that a
delivery of a repo with `PREVIEW.md` and tests holds no task id (item 26 closes the source).

## 5. Package 5: operation

### Item 28. Windows notifications

A new `Notifier` adapter in `packages/adapters` next to the terminal and file notifiers: on
Windows it shows a toast through PowerShell (`powershell.exe -NoProfile -NonInteractive`,
`Windows.UI.Notifications` with a `NotifyIcon` balloon fallback), spawned detached with a 10
second timeout; arguments are passed so that task text cannot be executed (no string
interpolation into the script: pass title and body through environment variables). On other
systems, or when the spawn fails, it does nothing and logs once. Nothing is installed.

Events: a task waits for the Operator (answers, plan approval, preview, merge approval), a task
is blocked, a task is done, and the day's spend crosses 80 percent of the daily cap (once per
day). The runner sends them, so they arrive with no terminal open. Config
`notifications.desktop` (default `true`), env `APPTORIA_NOTIFICATIONS=off`. Texts are short, in
the task language, and carry the next command.

### Item 29. One field per question

Today the answers file has a choice and a details field per question, and text in the choice is
"Unknown option" (`packages/cli/src/answer-command.ts`, `packages/core/src/questionnaire.ts`).

Change: one `answer` string per question.

- A single letter (case-insensitive, optional dot or parenthesis) that names an option is that
  option, exactly as written.
- Empty means "use the recommended option".
- Anything else is free text. It is stored verbatim and interpreted by one small model call per
  questionnaire (the cheapest configured model; reserve class "answer interpretation") into:
  chosen option ids if any, and the requester's own words as the binding instruction. The
  supervisor's plan step receives both; the free text wins over the option text.
- The old two-field files still parse (choice plus details becomes "<letter>. <details>" or
  free text).
- The template file `answer --template` writes has one field per question and one comment line
  that explains the two ways to answer.

### Item 30. `answer` without a file

`apptoria answer T-NNNN` with no file prints the questions with their options and the
recommended one, then the two commands to answer (`--template <file>`, `--answers <file>`).
Exit code 0.

### Item 31. A faithful `status`

In `packages/cli/src/status.ts` and what feeds it:

1. The daily cap shown is the runner's: the runner records its effective cap (and its source:
   env, config, default) in the runner state when it starts; `status` reads it and says so.
   When no runner is running, it shows the caller's value marked "(this shell; no runner)".
2. A task blocked by budget shows the exact `resume --add-budget` command (item 15).
3. A clarification question is shown in full, wrapped, not cut.
4. "N decisions wait for your approval" counts only brain entries still pending; verify the
   stale count after `brain approve` and fix the query.
5. One line about turns per task: who it waits behind and for which files, from one function.
   Verify the turn note that names files of the wrong task and fix it.
6. All times in local time with the same format.

### Item 32. The title follows the plan

When a plan is approved (or auto-approved) and its `goal` differs from the task title, the
task gets `displayTitle` from the plan goal (trimmed to 200). `status`, `review`, and
notifications show it; the original title stays in the task record and the audit log. Branch
names do not change.

### Item 33. Tool rule false positives

In `packages/hooks` (verify rule ids in the code):

- G2 refuses search patterns with brace lists or `*.json`: allow globs in the pattern argument
  of search tools; keep refusing paths outside the worktree.
- B9 and B11 read a regular expression argument of `grep` or `rg` as a path: parse the command
  so that the pattern operand is not path-checked.
- B17 refuses `PORT=<n>` for a preview or dev server: allow `PORT` as an environment prefix.
- Guidance: the builder prompt and the refusal message for package runners say how to run one
  test file without installing anything: `npx --no-install vitest run <file>` (or the product's
  test script with a path), and that `npx` without `--no-install` stays refused.

Each fix has a test with the exact command from the trial transcripts when the summary below
has it; the denied commands are in the trial report, not in the repository, so the tests use
equivalent commands.

### Item 34. Failure class "factory defect"

`packages/core/src/failure.ts` gains the class `factory_defect`: a failure caused by the
factory, not by the agent or the product. Classified by code in these cases: output rejected
after a valid result existed (item 22), a tool refusal later matched by an allow rule, a
capture that could not run, a budget cut inside a step, a plan rejected for a path rule.
`apptoria failures` groups by class and shows the factory defect count and cost first. The
learning machine does not write product lessons from factory defects.

### Item 35. Automatic previews

Decision 0029. New preview mode `auto`, the default for every task kind (replaces
`per_milestone` for new projects and `off` for the rest in `defaultPreviewConfig`).

Rule, in `previewDue` (`packages/core/src/preview.ts`), for `mode: "auto"`:

- Only for increments (never fix rounds, as today) and only when the task changes UI (the same
  detection the reviewers use; verify `review/ui-detect.ts`). No UI: no preview.
- "Parts" are the plan's increments, numbered from 1.
- A preview is due after every second part (2, 4, 6, ...) and after the last part. A part that
  is both gives one preview. So: 1 or 2 parts give one preview at the end; 3 parts give two
  (after part 2 and at the end); 5 parts give three (after 2, after 4, at the end).
- An intermediate preview needs a usable increment (`usable: true`); when part 2 is not usable
  the preview moves to the next usable part. The final preview is always due.
- `PreviewDueInput.unit` gains `index` and `total`; `hasUi` is a new input.

The other modes are unchanged. `--previews off` turns them off for a task; the product default
in `brain/factory.json` still wins over the built-in default. `apptoria task` prints the mode;
`status` and `plan --show` say how many previews the plan implies ("previews: after part 2 and
at the end"). Previews off globally (`APPTORIA_PREVIEWS=off`, config) still wins.

## 6. Tests and acceptance

- Unit tests for every rule above, in the package that owns it.
- A handler-level scenario with the fake engine for: accept a finding on a blocked task and
  reach merge approval with no model call (items 4, 5, 14); a bounded medium change that merges
  alone and one that fails condition 2 (item 13); a budget reserve block that shows the command
  and loses no work (item 15); a resumed review that reuses finished reviews (item 16); a three
  part task with UI that pauses for a preview after part 2 and at the end (item 35).
- The existing suites stay green on Linux and Windows.
- Acceptance by the Operator, after merge: finish the blocked trial task with `accept`, then a
  short repeat trial of six small features under a $30 cap. Targets: at least four of six with
  no intervention other than previews, average cost per small feature under $4, no factory
  trace in the product diff, no task without a way out.

## 7. Out of scope

- The visual quality of the web template (a design task of its own).
- Removing old test data and trial leftovers (a list goes to the Operator first).
- A redesign of the supervisor's full path and a dedicated cut of the builder's context; items
  18 and 19 are the bounded part.
- Phase 2 work.
