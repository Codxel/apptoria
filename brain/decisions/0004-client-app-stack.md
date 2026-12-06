# 0004. Default stack for web apps

- Status: proposed (amended by 0014)
- Date: 2026-12-05
- Author: factory (plan step 2)
- Scope: factory
- Tags: stack, clients, frontend, backend, database

## Context
The factory builds any type of software (decision 0014). A default for the most common case, a web app with a database, lets the brain, templates, and reviewers be reused when requirements do not point to another stack.

## Decision
Default for web apps: Next.js + TypeScript + Postgres + Tailwind. It is a default, not a restriction: the Product Supervisor picks another stack whenever the product's requirements call for it (mobile, desktop, CLI, API only, data, automation, an existing codebase, or a Client's own platform). Hosting (for example Vercel + Supabase) is deferred to phase 2+, decision 0013.

## Consequences
Confirmed or changed with the first real app (plan step 4). Until then it remains proposed. Other stacks join the brain as stack profiles (0014).
