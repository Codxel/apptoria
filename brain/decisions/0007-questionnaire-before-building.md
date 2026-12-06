# 0007. Analysis and questionnaire before building

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: spec, requirements, questionnaire, brain

## Context
Building on assumptions is the most expensive thing the factory can do: tests, code, and reviews get thrown away if the requirement was misunderstood.

## Decision
The intake flow is: requester input, requirements analysis, questionnaire, answers, then either repeat the analysis or deliver a ready plan for final approval or further refinement. The questionnaire only includes ambiguous points that the requester, the brain, and the factory's standards don't resolve. Every question offers one or more predefined options (single or multiple choice) and always a free-text field. Every plan point declares its source, and if it was resolved with the brain, links the exact entry.

## Consequences
An analysis with unsourced points is invalid and the orchestrator rejects it. Answers useful for future tasks are proposed as brain entries. Details in `docs/intake-questionnaire.md`.
