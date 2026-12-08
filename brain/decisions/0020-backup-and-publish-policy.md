# 0020. Backup and publish policy

- Status: accepted (by the Operator on 2026-12-07)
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
- It pushes the default branch only; other branches and tags only when named. There is no force, no `--all`, and no mirror. (Amended on 2026-12-07: it delivers the product only; see the amendment below.)
- It never creates a GitHub repository: the remote must exist, or `--url` adds one the Operator created. The Operator confirms after seeing every ref and how far ahead it is; `--dry-run` shows the same and pushes nothing.
- It refuses URLs with embedded credentials, the factory clone itself, and any ref whose tree contains `.apptoria/`, `factory.db`, or a secret file.
- `GITHUB_TOKEN` is optional and only for `https://github.com/` remotes. It reaches git as environment config for that one process, never in a URL, an argument, git config on disk, or the CLI's own environment. Without it, git uses the Operator's own credentials.
- Every attempt is recorded and listed by `factory projects`.

## Amendment (2026-12-07)
Amended by the Operator on 2026-12-07: publish delivers the product only, and everything it needs to run. The factory's internal elements stay in the factory, the same way a car is delivered without the molds of its chassis.

- A publish builds one delivery commit: the tree of the default branch tip minus the factory-internal paths (today the `brain/` folder at the repo root; the list is `INTERNAL_DELIVERY_PATHS` in `packages/core/src/delivery.ts`), built with git plumbing in a temporary index, never touching the working tree or the local branches.
- Its parent is the remote branch tip, fetched first, so the push is a fast-forward; with no remote branch it is a root commit. The local ref `refs/apptoria/delivery/<branch>` keeps the last delivered commit. When the remote has commits that did not come from a delivery, or already holds internal paths from an earlier publish, publish warns; rewriting the remote history is the Operator's call, and publish never forces.
- The message is neutral (`Release <YYYY-MM-DD>`, or `--message` checked by the leak filter, task ids, and factory words), and the author and committer are the product repo's own git identity. Without one, publish refuses; the factory identity never signs a delivery.
- When the delivered files equal the remote tip's, nothing is pushed. Other branches and local tags are refused, because they carry the factory's history; `--tag <name>` tags the delivery itself.
- `.apptoria/`, `factory.db`, and secret files are still refused anywhere in the branch, never silently left out. Token handling, the URL credential refusal, scrubbing, and the `publications` record (now the delivery sha) are unchanged.

## Consequences
A lost machine costs at most a day of work when a target folder is set, and a restore is a tested command instead of a manual procedure. Uncommitted changes in a product are not backed up; the manifest flags them. Nothing reaches GitHub without the Operator's command and confirmation, and a mistaken push cannot overwrite remote history. Both tools are local-phase surfaces: in phase 2, when state lives in Postgres and products on GitHub, they are replaced by managed backups and pull requests without touching the machines.
