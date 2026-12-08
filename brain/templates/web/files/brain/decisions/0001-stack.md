# 0001. This product uses the web stack profile

- Status: accepted
- Date: {{date}}
- Author: Operator (apptoria new)
- Scope: project
- Tags: stack, web

## Context
{{operator}} created {{projectId}} with `apptoria new --stack web`. A product needs one stack that every task builds on.

## Decision
This product uses the factory's web stack profile: Next.js with the App Router, TypeScript in strict mode, Tailwind, npm, and Postgres behind one data module with an in-memory implementation for tests.

## Consequences
The first task creates `package.json` and the application. Another stack needs a new decision that supersedes this one.
