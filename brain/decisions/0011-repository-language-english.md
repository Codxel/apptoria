# 0011. Repository language is US English

- Status: accepted
- Date: 2026-12-06
- Author: Operator
- Scope: factory
- Tags: conventions, language, documentation

## Context
The design was first written in Spanish. The repository will be shared more widely over time, and English is the common language for code and tooling.

## Decision
Everything in the repository is written in US English: code, comments, docs, brain entries, file names, commit messages, and PR text. Client-facing content (app copy, questionnaires, plans, and previews shared with a Client or User) is written in Spanish or English depending on the client.

## Consequences
Agents write repository content in English regardless of the language of the request. The client renderers produce the Client's or User's language. Recorded in `brain/conventions.md`.
