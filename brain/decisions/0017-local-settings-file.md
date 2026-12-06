# 0017. Local settings file

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: security, configuration, local, phase-1

## Context
Phase 1 read every setting, including the API key, only from environment variables. On Windows that means setting variables in each terminal or in the user profile. The Operator wants one file inside the project folder for keys and settings (decision 0015).

## Decision
The `factory` CLI loads `.env` from the factory folder at startup.

- `.env` is ignored by git and by the image build. `.env.example` is the committed template.
- A variable already set in the environment wins over the file, so the container and CI keep using real environment variables.
- Values are merged only into the CLI's own settings, never into `process.env`, so product commands and other child processes do not inherit them. Agents receive only what the agent environment allowlist passes, and the key goes only to its engine.
- Every agent tool policy already blocks `.env` and `.env.*` (except the example templates), so no agent can read the file. Values are never logged or written anywhere else.
- One key variable per provider (decision 0016), for example `ANTHROPIC_API_KEY`.

## Consequences
Amends decision 0013 and the earlier "environment only" rule: the key may live in this one git-ignored file on the Operator's machine. Anyone with access to the machine's disk can read it, so the key keeps its monthly spend limit and is rotated if the machine is shared or lost.
