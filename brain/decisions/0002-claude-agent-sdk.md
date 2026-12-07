# 0002. Claude Agent SDK as the agent engine

- Status: accepted (model for the spec step amended by 0012)
- Date: 2026-12-05
- Author: Operator (plan step 2)
- Scope: factory
- Tags: stack, agents, models

## Context
Agents need to read and edit files, run commands, and use subagents, hooks, and permissions. Building that by hand on top of the API is a lot of work.

## Decision
Use `@anthropic-ai/claude-agent-sdk` in TypeScript. Default models: Opus 5.5 for spec, builder, approver, risk, security, and UI; Sonnet 5.5 for code review, UX, and the brain writer; Haiku 5.5 to normalize intake. Authentication with a Console API key that has a spend limit.

## Consequences
Models are changed in `factory.config.ts`. A reviewer from another family is added through a `ReviewerProvider` adapter, not by changing the engine.

Amended by 0016: the SDK is the phase 1 engine behind the factory's `AgentRunner` interface, so another provider is an adapter, not a rewrite.
