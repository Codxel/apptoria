# 0016. Provider-independent factory

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: agents, models, providers, architecture, phase-1

## Context
Decisions 0002 and 0006 put every agent on the Claude Agent SDK and Claude models. That is the right engine today, but the Operator wants the factory to be able to use any model or provider later without a redesign, and without giving up any capability the current engine has.

## Decision
The factory is provider-independent by design. Claude stays the only implemented engine in phase 1.

1. **Agent engine behind the factory's interface.** Every machine runs through the `AgentRunner` port, never through a provider SDK. Each provider is one adapter (`ClaudeAgentRunner` today). Adding a provider means adding an adapter, not changing machines or the orchestrator. This covers every machine, not only reviewers (the `ReviewerProvider` of decision 0006 becomes one use of it).
2. **No lowest common denominator.** The interface does not cut capability down to what every provider can do. Each engine declares its capabilities (file edits, shell commands, subagents, tool-call hooks, permission policies, structured output, MCP tools). Each machine declares what it needs. At startup the orchestrator refuses a configuration that assigns a machine to an engine missing a required capability, instead of running it degraded. The Claude engine keeps everything it does today.
3. **Security does not depend on the provider.** Tool-call policies (deny by default, secrets, paths, shell rules) live in the factory's own code. Any engine must route every tool call through them; an engine that cannot is not allowed for machines that use tools.
4. **Provider-neutral configuration.** `factory.config.ts` names a `provider` and a `model` per machine (and per fallback). Model ID checks move from core into each provider's adapter. Provider-specific options sit in a separate `providerOptions` field, so the common shape stays the same.
5. **Keys per provider, from the environment only.** Each adapter reads its own key variable (`ANTHROPIC_API_KEY` for Claude). Keys are never in files, logs, or chat (decision 0013 rules still apply).
6. **Client output stays neutral.** The leak filter keeps provider and model names out of everything a Client sees (decision 0009).

## Consequences
Amends 0002 (the Claude Agent SDK is the phase 1 engine, behind `AgentRunner`) and 0006 (another family is added as an engine adapter). Milestone 2 changes the config schema and the engine selection (`APPTORIA_AGENT_RUNNER` becomes a provider name) and adds capability checks; no second provider is built until the Operator asks for one.
