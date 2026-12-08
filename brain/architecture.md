# Architecture (summary for agents)

- Guiding principle: design for all 3 phases and build only what the current phase needs, without closing doors (decision 0010). Every external dependency sits behind an interface.
- Orchestrator in TypeScript (`packages/orchestrator`), not an agent; the sequence of steps is code, agents only solve one step.
- Authority: Operator > factory rules and orchestrator > Product Supervisor (Fable 5.2) > other agents (decision 0012).
- Agents built on the Claude Agent SDK. Per-machine models in `factory.config.ts`.
- Each task: ID `T-NNNN`, branch `factory/T-NNNN-description`, its own worktree.
- Before building: requirements analysis, a questionnaire if anything is ambiguous, and a plan with the source of each decision (cite the brain when used, in the internal plan only).
- Optional previews per usable increment, from the task's branch.
- Agent output is always JSON validated with a zod schema.
- Phase 1 runs locally on the Operator's machine (decision 0013): state in SQLite, products as local repos published to GitHub at will with `apptoria publish`, audit in `.apptoria/runs/<task-id>/` inside the factory folder (everything the factory writes stays there, decision 0015), daily `apptoria backup`. The orchestrator is container-ready for phase 2.
- Only the orchestrator merges into a product's `main`, through the `risk-gate` merge gate; medium or high risk requires `apptoria approve` from the Operator (PR approval once on GitHub).

Full document: [docs/architecture.md](../docs/architecture.md).
