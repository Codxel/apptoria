# 0019. Background runner and leases

- Status: proposed (draft for the Operator to accept or edit)
- Date: 2026-12-07
- Author: Factory (drafted in milestone 3)
- Scope: factory
- Tags: runner, concurrency, local, cost, phase-1

## Context
Until milestone 2 a task ran only while its terminal was open, one per terminal, and a closed window or a reboot stopped it. Milestone 3's goal is to queue three tasks for two products, close the terminal, and find them finished or waiting on return. The pieces existed (re-entrant handlers, a task lock, a SQLite store), but the lock treated any live pid as its holder, so a reused pid after a reboot could block a task forever, and nothing counted how many runs were in flight across processes.

## Decision
One local background runner runs tasks, each in its own worker process, and every run holds a lease in the database.

- `factory runner start` starts a detached daemon that survives the terminal; `stop` drains by default (`--now` stops at once), and `status`, `logs`, and `restart` complete the set. It runs up to `limits.maxConcurrentTasks` (3) tasks at once. Running in a terminal with `runner start --foreground` is the documented fallback.
- Every run, in the runner or in a terminal, holds a heartbeated lease. Capacity is the count of live leases, so terminal runs count. A lease that stops heartbeating is reaped and the task continues from its last completed step by running the driver again; no separate resume cursor exists.
- The runner claims only tasks handed to it (`dispatch = runner`) in a state with a handler, with no live lease and no `notBefore` in the future. Tasks created before milestone 3 and terminal runs the Operator interrupts stay `manual` and are never taken over.
- When a runner runs, `task`, `resume`, `answer`, `plan`, `approve`, and `reject` hand the run to it and return; with no runner, or with `--foreground`, they run in the terminal (open point 1 of the milestone 3 design). Human waits (questions, plan approval, the final decision) are always answered in a terminal and take no slot.
- A worker that crashes or whose lease expires counts as an abandon: one delayed retry, then `blocked` after `runner.maxAbandons` (2) in a row, so a crashing task cannot spend in a loop.
- The task lock file records the pid and its start time, and a lock from before the last boot is stale.
- The runner also runs housekeeping: answer reminders and blocks for stale waits, log rotation, and the daily backup.
- Autostart at logon is printed by `factory runner autostart --print` and never installed by the factory (open point 6).

## Consequences
Tasks run while the Operator is away and survive restarts and reboots, with at most one paid step repeated after a hard stop. The runner never pushes and never decides for the Operator. Up to three tasks with four reviewers each can run at once, which the per-task and daily caps bound. The loop talks only to ports, so in phase 2 a container worker runs the same loop over a Postgres queue (`FOR UPDATE SKIP LOCKED`) without a redesign. Whether the detached daemon survives closing the terminal on every Windows setup is settled by the Operator's smoke; the foreground fallback needs no code change.
