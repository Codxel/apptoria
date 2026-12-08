# 0024. The command is called apptoria

- Status: accepted (by the Operator on 2026-12-08)
- Date: 2026-12-08
- Author: Factory (requested by the Operator)
- Scope: factory
- Tags: cli, naming, phase-1

## Context
The product is called ApptorIA, but its command line was `factory` (`corepack pnpm factory task ...`). The Operator found the mismatch confusing and asked that the command carry the product's name.

## Decision
- The command is `apptoria`: the pnpm script `corepack pnpm apptoria ...` in the ApptorIA folder and the `apptoria` bin when linked. Help, hints, notices, hook messages, docs, and examples use it.
- `factory` stays as an alias for a transition period: the same pnpm script and bin, with the same behavior. Started that way, the CLI prints one line on stderr that the command is now called apptoria (not for `gate` and `worker`, which the merge hooks and the runner start). Hooks installed before this change keep working through the alias; `apptoria hooks status` shows them as outdated and `apptoria hooks install` rewrites them.
- Inside the code "factory" stays the name of the system's role and its internal parts (the factory brain, the factory config, the decision actor `factory`, branches `factory/...`, `factory.json`). Only the command a person types changes.
- The publish rule that refuses internal names in a delivery message keeps refusing `apptoria`, `factory`, and `fábrica`: all three name the tool that built the product, not the product.
- Accepted decisions written before this one keep the old command name as a historical record; this decision supersedes the name in all of them.

## Consequences
The Operator types `corepack pnpm apptoria ...`. The alias can be removed in a later milestone after the Operator confirms nothing on their machine still calls `factory`, including installed merge hooks.
