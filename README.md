# ApptorIA

An autonomous software factory. A natural-language task goes in (GitHub issues and production errors join in phase 2); a change comes out that is specified, built with TDD, reviewed by independent agents, and merged, or a PR waiting for human approval if the change is risky.

Roadmap:

1. **Personal development tool** (now): runs locally on the Operator's machine; products are local projects published to GitHub at will.
2. **Services and software sales:** turnkey custom apps for commerce and logistics, in Spanish and English, with the Operator as the Client's intermediary.
3. **Self-service:** the User describes their app and receives it.

## Documentation

- [Architecture](docs/architecture.md): diagram, machines, models, stack, and evolution.
- [Chain of command](docs/chain-of-command.md): who decides what, how roles interact, and escalation.
- [Intake questionnaire](docs/intake-questionnaire.md): requirements analysis, questions, and ready plan.
- [Previews](docs/previews.md): usable mini versions during development.
- [Brain](docs/brain.md): persistent memory of decisions.
- [Task lifecycle](docs/task-lifecycle.md): states, risk, limits, and audit.
- [Build plan](docs/build-plan.md): milestones for the minimum version.
- [brain/](brain/): the factory's own brain.

## Status

Design (step 2 of 4). No code yet.

## Language

This repository is in US English. Client-facing content is written in Spanish or English depending on the client (see [brain/conventions.md](brain/conventions.md)).
