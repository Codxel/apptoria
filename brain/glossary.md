# Glossary

Terms used by the docs, the brain, and the agents. Always used with this meaning.

| Term | Meaning |
|---|---|
| **Operator** | The person or people who own the factory, configure it, and approve its output: plans, medium- or high-risk merges, and brain changes. Docs always refer to this role, never to anyone's name. There can be more than one Operator (phase 2+). |
| **Client** | Whoever commissions an app in phase 2 (turnkey service). **Does not interact with the factory directly:** the Operator is their intermediary, relaying the questionnaire, plan, and previews, and bringing their answers, approval, and feedback back to the factory. Never sees internal factory information. |
| **User** | Whoever uses the self-service platform in phase 3 (the first role that deals with the factory with no intermediary), or the end user of an app the factory built, depending on context. |
| **Requester** | Generic term for whoever a task's questionnaire, plan, or preview is for: the Operator (phases 1 and 2, including on the Client's behalf) or the User (phase 3). |
| **Orchestrator** | The TypeScript code that moves a task through the machines, enforces limits, and starts every agent. Not an agent. Second in authority, together with the factory rules, after the Operator. |
| **Factory rules** | Hooks, the `risk-gate` merge gate (plus branch protection once on GitHub), `brain/security.md`, budgets, and limits. No agent can override them. |
| **Product Supervisor** | The agent (Fable 5.2) that owns each product: analyzes requirements, writes the questionnaire and the spec, sets scope and priorities, and answers in-scope questions from other agents. Ranks below the Operator, the orchestrator, and the factory rules, and above every other agent. |
| **Product** | An app the factory builds and maintains. In phase 1, a local git repo in the Operator's workspace, published to GitHub only with `apptoria publish`. |
| **Task** | The factory's unit of work, with its own `T-NNNN` ID, branch, and log. |
| **Machine** | A factory step: code, agent, or human. |
| **Brain** | Persistent memory of decisions, conventions, and context. |
| **Preview** | A usable mini version of the app published during the build. |
| **Internal plan** | The version of the plan with the source of each decision, for the Operator only. |
