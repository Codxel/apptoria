# 0025. Local previews served by the runner

- Status: proposed
- Date: 2026-12-08
- Author: Factory (drafted in milestone 6)
- Scope: factory
- Tags: previews, runner, feedback, local, security, phase-1

## Context
Decision 0008 made previews optional, with a frequency the requester chooses, and decision 0013 put them on `localhost` in phase 1. `docs/previews.md` planned to serve a preview from the task's worktree after a quick security review by a model. Two things in the code as built stand against that: the builder keeps writing in the task worktree while the Operator looks at a preview, and a task runs in a worker process that exits when the task waits, so nothing that belongs to the task can keep a server running. The Operator settled the open choices before the design of milestone 6.

## Decision
- Phase 1 previews are local only: an app on `localhost`, started on the Operator's PC. Nothing is deployed to the internet. The `PreviewHost` port stays, so phase 2 adds hosted previews as a second adapter.
- A preview runs from its own git worktree, pinned at the verified commit of its increment, inside the factory data folder. It is removed when the task merges or is cancelled, or after 14 days.
- Preview servers are child processes of the background runner. A table of previews says what should run; the runner makes the machine match it. When the runner stops or starts, every preview is marked stopped; `apptoria preview T-NNNN --open Pn` starts one again. Nothing restarts on its own. A stop waits for a preview install in progress. Without a runner a preview is recorded and not served until a runner starts.
- At most 3 previews run at once (`previews.maxRunning`). Starting one more stops the oldest. Ports come from a configured range (4300 to 4399).
- No model security review before a preview in phase 1. Code checks only: tracked secret files are left out, the Operator's secret values must not appear in the source, the app gets a scrubbed environment without the API key or the Operator's variables, the product's `.env` files are not used, and an app that answers beyond loopback is stopped. The model review returns in phase 2 for hosted previews.
- The product provides its own sample data: a `seed:preview` script (or `preview.seed` in `brain/factory.json`) and a `PREVIEW.md` with the test users. The plan and the builder of a task with previews on are told to create them. Without them the preview still starts and the note says there is no sample data. The factory installs the dependencies in each preview worktree, and nothing for a package without dependencies.
- The app itself shows the banner "Preview, not the final version" with the task id and the date, from variables the factory passes (`APP_PREVIEW`, `APP_PREVIEW_LABEL`, and four more). The names carry no factory name because they appear in the product's source. No proxy.
- All five modes work: `off`, `per_milestone`, `every_n_tasks`, `daily`, `on_demand`. The mode comes from `apptoria task --previews`, else from the product's `brain/factory.json`, else `per_milestone` for a new project and `off` otherwise. `apptoria preview T-NNNN --now` asks for one in any mode.
- The browser is never opened without a command. A notice carries the URL and what to test; `apptoria preview T-NNNN --open Pn` opens it.
- The "what to test" note is written by the `previewNote` machine from the increment and its acceptance criteria, with known limitations, and must pass the leak filter. When the machine fails or has no budget, code writes the note from the acceptance criteria. The note never blocks.
- The build never waits for feedback. `apptoria preview T-NNNN --feedback` records a comment; when the next increment is verified it goes to the analysis of the same task as "keep refining". The updated plan keeps the increments already built; when it changes the scope it waits for the Operator through the existing plan approval. Feedback given after the last increment blocks automatic merge with the gate reason `feedback_pending`; `apptoria review` shows it with the `apptoria reject --comments-file` command, and `apptoria approve` merges as asked.
- A preview that does not start is recorded with its reason and a failure class (environment or guidance, decision 0023), announced once, and never stops the task.

## Consequences
Amends `docs/previews.md` and the phase 1 row of decision 0008: a preview comes from a pinned worktree of the task's branch, not from the task worktree, and has no model review in phase 1. Code written by the builder runs on the Operator's PC for as long as a preview is up, with the rights verification already has; the security reviewer still reviews the whole change before any merge. Each preview has its own installed dependencies, so disk use is bounded by a limit on preview worktrees and by the cleanup rules. A preview of the last increment lives only until the task merges, which can be minutes with automatic merge. In phase 2 the same records, due rules, note, and feedback path serve hosted previews: the adapter changes, a model review is added before a deployment, and the Operator passes the note and the URL to the Client.
