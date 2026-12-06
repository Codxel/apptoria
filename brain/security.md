# Security (cannot be relaxed at lower layers)

- No agent pushes to `main` or uses `--force`.
- No agent reads `.env`, credentials, or production data.
- No secret ever enters a model's context.
- Source labels (user, brain, standard, assumption, question), brain paths, and machine and model names are internal: they never appear in anything visible to a Client or phase 3 User.
- Every change to migrations, authentication, payments, or infrastructure is high risk and approved by a human.
- User input is always validated on the server; database queries are always parameterized.
