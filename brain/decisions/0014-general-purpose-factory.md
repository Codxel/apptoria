# 0014. The factory builds any type of software

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: product, scope, stack, clients

## Context
Earlier drafts limited phase 2 to commerce and logistics apps and treated one stack as the only option. The Operator wants a factory that takes any order and produces any type of software (web, mobile, APIs, CLIs, automations, integrations, data work, and so on) in every phase.

## Decision
- No phase limits the type of software. A niche such as commerce and logistics can be a marketing focus, never a constraint.
- The Product Supervisor picks the stack for each product from its requirements, recording the choice and its reason in the plan and in that product's brain. When requirements do not point anywhere, it uses the default stack from decision 0004.
- The factory brain grows a library of stack profiles and templates (one per stack: conventions, test tooling, preview recipe, security checklist). A new stack starts without a template and becomes one after its first product.
- Builders, reviewers, and the risk classifier read the product's stack profile instead of assuming one stack.

## Consequences
- Amends 0004: Next.js + TypeScript + Postgres + Tailwind is a default, not a restriction.
- The first products in any new stack carry more questions and review, until the brain has its profile.
- A stack with no automated tests or previews available still passes the same gates: the Supervisor's acceptance criteria name how each one is checked.
