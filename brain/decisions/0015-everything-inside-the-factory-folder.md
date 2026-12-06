# 0015. Everything inside the factory folder

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: infrastructure, local, security, phase-1

## Context
In phase 1 the factory runs on the Operator's machine (decision 0013). The first local runs wrote outside the clone: the factory data folder defaulted to `~/.apptoria`, products to `~/apptoria-projects`, and pnpm put its package store at the drive root. The Operator wants to see, back up, and remove everything the factory creates in one place, and nothing installed or written elsewhere without asking.

## Decision
By default, everything the factory and its tooling write lives inside the factory folder (the clone), in git-ignored folders:

| What | Default location |
| --- | --- |
| Factory data: database, audit log, worktrees | `.apptoria/` (`APPTORIA_HOME`) |
| Product repos | `.apptoria/projects/` (`APPTORIA_PROJECTS_DIR`) |
| Claude agent settings and caches (`CLAUDE_CONFIG_DIR`) | `.apptoria/claude/` |
| Temp files of agent processes (`TMPDIR`, `TEMP`, `TMP`) | `.apptoria/tmp/` |
| UI reviewer browsers, when downloaded (milestone 2) | `.apptoria/browsers/` |
| pnpm package store, metadata cache, and state | `.pnpm-store/`, `.pnpm-cache/`, `.pnpm-state/` (set in `pnpm-workspace.yaml`) |
| Test temp files | `.tmp/` (set in `vitest.config.ts`) |

Defaults resolve from the install location, not the current folder or the user's home. Environment variables still override every location, which is how the container uses `/data` and `/projects`.

A `--repo` path must be the root of a git repository. A plain folder inside another repository (for example inside the factory's own clone) is rejected instead of silently resolving to the outer repository.

Run pnpm from the factory folder: pnpm resolves the cache and state folders against the current folder.

Every new dependency, prerequisite, or location outside the factory folder is flagged to the Operator before a local run, and nothing is installed on the Operator's machine without permission.

## Consequences
These stay outside the folder because their owners decide where they live, and the factory does not change them: Node.js and git themselves, pnpm itself when installed through Corepack (its cache is in the user's local app data unless `COREPACK_HOME` is set), git's global configuration, and the operating system's temp folder used by tools the factory does not launch. `pnpm link --global` is optional and writes to pnpm's global folder.

Changing the pnpm store location makes pnpm reinstall `node_modules` once. Existing folders from earlier runs are left in place for the Operator to remove. Amends the paths in decision 0013 and `docs/architecture.md`.
