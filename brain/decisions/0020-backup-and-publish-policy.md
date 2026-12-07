# 0020. Backup and publish policy

- Status: proposed (draft for the Operator to accept or edit)
- Date: 2026-12-07
- Author: Factory (drafted in milestone 3)
- Scope: factory
- Tags: backup, publish, github, security, local, phase-1

## Context
In phase 1 the factory's state, its audit log, and every product live on one machine (decisions 0013 and 0015). A lost disk loses all of it. Products are published to GitHub only when the Operator chooses, and nothing may reach GitHub on its own: not a product, not factory data, not a secret.

## Decision
The factory backs up everything that cannot be rebuilt, every day and on demand, and pushes a product only when the Operator runs `factory publish`.

Backup:
- `factory backup` writes `<APPTORIA_HOME>/backups/<id>/`: a consistent snapshot of the database (`VACUUM INTO`, checked with `integrity_check`), the `runs/` folder with a SHA-256 per file, a git bundle of every registered product with all branches and tags, and a manifest. `.env`, worktrees, agent settings, temp files, and browsers are left out on purpose.
- When `APPTORIA_BACKUP_DIR` is set, each finished backup is copied there and checked. The folder must exist and must not be inside `APPTORIA_HOME`; an external drive or a synced cloud folder fits. A failed copy leaves the local backup and warns.
- The runner takes one daily; `factory status` warns when the last one is older than 48 hours.
- Retention: 7 complete local backups and 30 off-machine; the only complete backup is never deleted.
- `factory backup restore --into <empty folder>` verifies the hashes and rebuilds the data folder and the product repos in a new folder; it never restores in place.

Publish:
- `factory publish <project>` is the only code path that pushes. The runner, the workers, the housekeeping jobs, and the agents never push.
- It pushes the default branch only; other branches and tags only when named. There is no force, no `--all`, and no mirror.
- It never creates a GitHub repository: the remote must exist, or `--url` adds one the Operator created. The Operator confirms after seeing every ref and how far ahead it is; `--dry-run` shows the same and pushes nothing.
- It refuses URLs with embedded credentials, the factory clone itself, and any ref whose tree contains `.apptoria/`, `factory.db`, or a secret file.
- `GITHUB_TOKEN` is optional and only for `https://github.com/` remotes. It reaches git as environment config for that one process, never in a URL, an argument, git config on disk, or the CLI's own environment. Without it, git uses the Operator's own credentials.
- Every attempt is recorded and listed by `factory projects`.

## Consequences
A lost machine costs at most a day of work when a target folder is set, and a restore is a tested command instead of a manual procedure. Uncommitted changes in a product are not backed up; the manifest flags them. Nothing reaches GitHub without the Operator's command and confirmation, and a mistaken push cannot overwrite remote history. Both tools are local-phase surfaces: in phase 2, when state lives in Postgres and products on GitHub, they are replaced by managed backups and pull requests without touching the machines.
