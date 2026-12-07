# 0018. Stop on non-retryable failures

- Status: accepted (by the Operator on 2026-12-07)
- Date: 2026-12-07
- Author: Factory (drafted in milestone 2), accepted by the Operator
- Scope: factory
- Tags: agents, retries, cost, security, phase-1

## Context
In the first paid run, task T-0001 ran the same analysis step four times and spent $2.58 while the engine refused the structured answer tool on every attempt. No retry could have succeeded: the cause was the factory's own wiring, not the model. The Operator only saw "the result has no structured output", with no word about the refused tool.

## Decision
A step is retried only when a retry can change the result, and every refused tool call is shown to the Operator with its rule.

- Each engine adapter classifies a failed run into one cause: `model_output`, `tool_refused`, `engine_config`, `auth`, `billing`, `transient`, or `unknown`.
- `tool_refused`, `engine_config`, `auth`, and `billing` stop the step at once: no retry, no fallback.
- A rejected answer is retried once with the errors as feedback; an engine error that is `transient` or `unknown` is retried once; a refusal reruns once on the configured fallback. At most three engine runs per step in any combination.
- Tool calls refused by the engine's own permission mode are recorded beside the guard's denials, with the rule `engine_permission`. Such a denial is a factory defect: every tool a machine may use is pre-approved, and policy is the guard's job.
- Every "step failed" note names the reason, the cause, the denied tool calls with their rules, and one sentence on what to do.
- After a step failure blocks a task, the next run of that step is a probe: exactly one engine run. When the same non-retryable failure blocked the task twice, `factory resume` refuses to retry without `--force` or instructions, and spends nothing.

## Consequences
A wiring defect costs at most one engine run per resume instead of a full retry cycle, and the Operator sees which tool was refused and by which rule. A transient failure that outlasts one retry blocks the task sooner; the Operator resumes it later. Classification is per adapter, so a new provider brings its own rules without changing the retry logic.
