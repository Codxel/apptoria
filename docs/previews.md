# Previews during development

## What they're for

A preview is a usable mini version of the app that the Operator can try in a browser while the factory keeps building. It lets the requester try the progress, catch misunderstandings early, and give feedback before the work is finished. By default the number of previews follows the size of the plan (`auto`, below); the requester can choose another frequency or none. Decision 0025 (proposed) records how phase 1 does it; this page describes what is built.

## Configuration

Each task has a preview mode, stored with the task:

```ts
type PreviewConfig =
  | { mode: "auto" }             // by plan size, only when the task changes UI (default for every kind)
  | { mode: "off" }              // no previews
  | { mode: "per_milestone" }    // one per usable increment of the plan
  | { mode: "every_n_tasks"; n: number } // the last increment of every nth task of the product
  | { mode: "daily" }            // at most one per local day and task, when an increment is verified
  | { mode: "on_demand" };       // only when asked: apptoria preview T-0042 --now
```

The mode comes from, in this order:

1. `apptoria task ... --previews <mode> [--every <n>]` (`--every` is required with `every_n_tasks` and refused otherwise).
2. The product's default in `brain/factory.json`, read at the default branch tip when the task is created:
   ```json
   { "preview": { "mode": "per_milestone", "start": "npm run preview", "seed": "npm run seed:preview", "path": "/" } }
   ```
   `start`, `seed`, `install`, `path` (the page `--open` opens), `readyTimeoutMs`, and `publicEnvPrefixes` (for example `["NEXT_PUBLIC_"]`) are optional; the commands are read at the preview's commit. No agent can write `brain/factory.json`.
3. `previews.defaultMode` in `factory.config.ts`: `auto` when it is not set (milestone 8, decision 0029). `by_kind` keeps the rule of milestone 6 (`per_milestone` for a `new_project` task, `off` otherwise); `off`, `per_milestone`, `daily`, and `on_demand` are also accepted.

`apptoria task` prints the mode of the new task.

### Automatic previews (`auto`)

The number of previews follows the size of the plan (decision 0029). The plan's increments are its "parts", numbered from 1.

- Only a task that changes UI gets previews. The test is the one the UI and UX reviewers use: `ui.enabled` in `brain/factory.json` decides when set, a `ui.start` means yes, otherwise a changed UI file (`.html`, `.css`, `.tsx`, `.vue`, and similar) on the task branch or a criterion checked by screenshot. A task with no UI gets none.
- A preview is due after every second part (2, 4, 6, ...) and after the last part. A part that is both gives one preview. So a plan of 1 or 2 parts gives one preview, at the end; 3 parts give two (after part 2 and at the end); 5 parts give three (after 2, after 4, and at the end).
- An intermediate preview needs a usable increment. When part 2 is not usable, the preview moves to the next usable part. The preview after the last part is always due.
- Fix rounds never get one, as in the other modes (only `--now` makes one).

`apptoria status T-0042` and `apptoria plan T-0042 --show` say what the plan implies, for example `previews: after part 2 and at the end`. Before the task has changed a file, the line starts with `if the task changes UI:` unless a criterion is checked by screenshot.

`apptoria preview T-0042 --now` asks for a preview in any mode, `off` included. `previews.enabled: false` in `factory.config.ts`, or `APPTORIA_PREVIEWS=off` for one session, turns previews off whatever the mode of the task: nothing is recorded or started.

Factory settings (`previews` in `factory.config.ts`, defaults shown): `defaultMode: "auto"`, `maxRunning: 3`, `portRange: [4300, 4399]`, `maxAgeDays: 14`, `maxWorktrees: 6`, `readyTimeoutMs: 120000`, `installTimeoutMs: 600000`, `seedTimeoutMs: 120000`, `openWaitMs: 180000`, `requireLoopback: true`, `noteMaxSteps: 8`.

## How it fits the flow

1. When writing the plan, the Supervisor splits it into **usable increments**: each one can be opened and tried on its own (for example, "1. login and product catalog", "2. create orders", "3. assign deliveries"). With previews on, the plan and builder prompts also ask for the preview script, the banner, sample data, and `PREVIEW.md` in the first increment.
2. When an increment passes verification (tests, build, the commit check) and a preview is due, the task goes to `previewing`. Code records the preview pinned at the verified commit and writes the "what to test" note, then the task moves on at once. There is no model security review in phase 1: code checks run instead (below).
3. The background runner serves the preview: its own git worktree pinned at that commit, the product's install and seed commands, then the app on a free port of `localhost`. The preview never runs from the task worktree, where the builder keeps writing, and never from `main`. Nothing is merged, so the risk classifier does not run.
4. The runner sends a notice with the URL, the first steps of the note, and the commands to open and comment. The browser opens only with `apptoria preview T-0042 --open P2`.
5. Feedback (`apptoria preview T-0042 --feedback "<text>"`) goes back to the same task. When the next increment is verified, it goes into a new analysis round as "keep refining". The updated plan keeps the built increments unchanged; it waits for the Operator only when the scope changed or a new approval reason appeared.
6. The build never stops to wait for feedback. A preview that fails to start is recorded with its reason and never stops the task.

```mermaid
flowchart LR
    BU[Builder finishes increment] --> CI[Verification]
    CI --> F{Preview due?}
    F -- no --> NX[Next increment]
    F -- yes --> PR["Record preview P2<br/>pinned commit + what to test"]
    PR --> NX
    PR -. runner .-> SV["Pinned worktree, code checks,<br/>install, seed, app on localhost"]
    SV --> FB[Feedback] --> AN[Next verified increment:<br/>analysis, keep refining]
```

## The background runner serves them

Preview servers are child processes of the background runner (`apptoria runner start`), so they keep running after the task's worker exits and after the terminal closes.

- **Without a runner**, a preview is recorded and its note is written, but nothing serves it: the list shows `waiting for the runner`, and it starts when the runner starts.
- **Stopping the runner stops every preview** and marks it `stopped (runner_stopped)`. Starting the runner again does not restart them; nothing restarts on its own. `apptoria preview T-0042 --open P2` starts one again; the worktree, the installed dependencies, and the seeded data are still there, so it takes seconds.
- **A stop waits for an install in progress**: the runner starts one preview at a time and finishes or fails that start before it stops.
- **At most 3 run at once.** Starting a fourth stops the one that started first (`evicted`); the ready notice names it.
- **A runner that was killed** can leave a server holding its port. The next runner start stops it (by its recorded process id, unless the PC restarted since) and marks it stopped; `apptoria doctor` lists ports of the range that answer while no runner runs.

## Code checks instead of a model review (phase 1)

- Tracked secret files (`.env`, `.env.local`, key and credential files; `.env.example` is allowed) are deleted from the preview worktree before anything runs.
- The task's changes are searched for the Operator's secret values and common key patterns; a hit fails the preview with `secret_in_source` (the detail names the file, never the value).
- The install, seed, and app get a scrubbed environment: no API key, no token, none of the `APPTORIA_*` variables. A fresh worktree has none of the product's untracked `.env` files.
- The app gets `HOST` and `HOSTNAME` `127.0.0.1`. A preview that answers on another network address of the PC is stopped and recorded as failed (`not_loopback`).

The model security review returns in phase 2, before a preview leaves the machine. The security reviewer still reviews the whole change before any merge.

## What the product provides

The conventions are in the web template brain (`brain/templates/web/files/brain/conventions.md`); a task with previews on asks the builder to follow them.

- A `preview` script (or `preview.start` in `brain/factory.json`) that listens on `PORT` and only on `127.0.0.1` (Next.js: `next dev -H 127.0.0.1`). Without one, the factory tries `ui.start`, then the `dev` and `start` scripts.
- A banner shown by the app itself when `APP_PREVIEW` is `1`, with the text of `APP_PREVIEW_LABEL` (`Preview, not the final version - T-0042 P2 - 2026-12-08`, in the task language). The factory adds no proxy and does not check the banner.
- A `seed:preview` script (or `preview.seed`) that loads fictional sample data and one test user per role, and a `PREVIEW.md` that lists them. Never real data. Without them the preview still starts, and the note says there is no sample data. `PREVIEW.md` is a shared file (milestone 8): tasks that each add a section to it do not wait for each other, and their sections are combined by heading at merge time ([operations.md](operations.md#shared-files)).
- No `.env` files: settings come from the environment and defaults in the code.

Variables the factory sets for the install, the seed, and the app:

| Variable | Value |
|---|---|
| `APP_PREVIEW` | `1` |
| `APP_PREVIEW_LABEL` | The banner text |
| `APP_PREVIEW_TASK`, `APP_PREVIEW_ID`, `APP_PREVIEW_DATE` | `T-0042`, `P2`, `2026-12-08` |
| `APP_PREVIEW_URL` | `http://localhost:<port>` |
| `PORT` | The chosen port |
| `HOST`, `HOSTNAME` | `127.0.0.1` |

The names carry no factory name on purpose: they end up in the product's source. With `publicEnvPrefixes`, the six `APP_PREVIEW` variables are also set under each prefix.

The install command comes from `preview.install`, then `verify.install`, then the package manager. A `package.json` without dependencies gets no install.

## The "what to test" note

The `previewNote` machine (Sonnet 5.5, effort low, at most $0.25 per note) writes `what-to-test.md` from the increment and its acceptance criteria, with what does not work yet. It gets no tools and no brain, its answer is validated, and the file passes the leak filter: no URL, command, file path, or tool or model name. When the machine fails or no budget is left, code writes the note from the acceptance criteria. The note never blocks the preview or the task. The URL is not in the note (the port can change on a restart); the notice and `apptoria preview` carry it.

## Feedback

- `apptoria preview T-0042 --feedback "<text>" [--on P2]` (or `--feedback-file <path>`, at most 4,000 characters) records a comment on the newest preview, or on the one named. It is recorded even when the preview is not running.
- It is taken when the next increment is verified. First the Supervisor tries a bounded adjust (milestone 8, `adjust` mode): one call that gets the plan, the built increments, and the comments, and may add at most 2 increments with their criteria or edit increments not built yet, and nothing else. An adjusted plan becomes the next plan version (`Feedback P1/F1 on a preview: plan adjusted (v2)`). When the comments need more (a new area, a change of scope, a change of something built), the answer says so, or fails the checks twice, and the full path runs as before: a new analysis round with the comments, then an updated plan. `01-spec/adjust/v<N>/adjust.json` records which way it went. Either way the built increments are kept as they are; a plan that changes them is rejected. A plan whose scope changed waits for `apptoria plan T-0042 --approve`; otherwise the build goes on with the next increment.
- **Late feedback**, given after the last increment was verified, is not analyzed. It blocks automatic merge with the gate reason `feedback_pending` (`feedback on a preview has not been used`), so the task waits at `human_review`. `apptoria review T-0042` lists it and prints `apptoria reject T-0042 --comments-file <path>` to send it to the builder; `apptoria approve T-0042` says the feedback was not used and merges as asked.

## Lifetime and cleanup

- A preview is removed (process stopped, worktree deleted) when its task merges or is cancelled, and after 14 days. The preview of the last increment lives only until the merge, which can be minutes with automatic merge; use `--no-auto-merge` on the task to keep it longer.
- At most 6 preview worktrees are kept on disk; the worktree of the oldest stopped preview is deleted first and rebuilt on `--open`.
- A merge or cancel while no runner runs removes what it can; the rest is removed when the runner starts.

## Commands

| Command | What it does |
|---|---|
| `apptoria preview` | Every preview that is not removed, by task, with `Previews: 2 running of 3` |
| `apptoria preview T-0042` | The previews of the task with status, URL, commit, and increment; the path of the newest note; feedback waiting and used |
| `apptoria preview T-0042 --open P2 [--no-browser]` | Opens it in the browser (or prints the URL); a stopped one is started again by the runner first |
| `apptoria preview T-0042 --stop [P2]` | Stops one preview, or every running one of the task |
| `apptoria preview T-0042 --now` | A preview of the newest verified commit, in any mode |
| `apptoria preview T-0042 --feedback "<text>" [--on P2]` | A comment for the next analysis (or `--feedback-file <path>`) |
| `apptoria task ... --previews <mode> [--every <n>]` | The mode of a new task (`auto`, `off`, `per_milestone`, `every_n_tasks`, `daily`, `on_demand`) |

`apptoria status` lists the previews that run, `apptoria runner status` shows their ports, `apptoria doctor` checks the port range and the browser command, and `apptoria config` shows the `previews` settings.

## Implementation

| Phase | How |
|---|---|
| 1 (personal tool) | Local, as above: `LocalPreviewHost` serves each preview from its own pinned worktree on `localhost`, as a child process of the background runner. Nothing is deployed to the internet. |
| 2 (clients) | Hosted preview deployments (provider decided in phase 2) as a second `PreviewHost` adapter, with a model security review before a deployment. The URL and the note go to the Operator, who decides whether and when to share them with the Client and enters the Client's feedback in the task. |
| 3 (self-service) | The preview is shown inside the platform, next to the chat with the User, who comments directly. |

## Cost

One model call per preview, the note, under its own $0.25 cap, the task budget, and the daily cap; expected well under $0.10. Feedback costs one bounded adjust call (reserve $0.60) when it fits, otherwise one analysis round and one plan step, like a plan refinement. Everything else is code.

## Artifacts it leaves

```
runs/T-0042/previews/
  request.json                 a waiting --now request (request.used.json once taken)
  P1/preview.json              commit, increment, status, URL, checks, note source (internal)
  P1/what-to-test.md           the note (client-safe)
  P1/note/                     the previewNote step: input, meta, transcript (absent when code wrote the note)
  P1/feedback.json             feedback entries (internal)
  P1/history.jsonl             one line per status change (internal)
  P1/server.log                install, seed, and app output, at most 256 KB (internal)
  feedback-pending.txt         waiting late feedback, written by apptoria review for reject --comments-file
runs/T-0042/01-spec/spec.v<N>.json   the plan's spec before feedback replaced it
<home>/worktrees/<tenant>/<project>/T-0042-P1   the preview worktree (deleted on cleanup)
```

The live state of every preview is one row of the `previews` table in the factory database, shared by the worker, the runner, and the CLI.
