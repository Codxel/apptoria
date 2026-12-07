# Orchestrator image. Phase 1 runs the same code locally; phase 2 runs this image in the cloud.
# Configuration comes only from environment variables (see .env.example).

FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/hooks/package.json packages/hooks/
COPY packages/brain-mcp/package.json packages/brain-mcp/
COPY packages/machines/package.json packages/machines/
COPY packages/orchestrator/package.json packages/orchestrator/
COPY packages/adapters/package.json packages/adapters/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-slim AS runtime
WORKDIR /app
# git is required at runtime: tasks run in git worktrees of each product repo.
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN corepack enable
ENV NODE_ENV=production \
    APPTORIA_HOME=/data \
    APPTORIA_PROJECTS_DIR=/projects
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/hooks/package.json packages/hooks/
COPY packages/brain-mcp/package.json packages/brain-mcp/
COPY packages/machines/package.json packages/machines/
COPY packages/orchestrator/package.json packages/orchestrator/
COPY packages/adapters/package.json packages/adapters/
COPY packages/cli/package.json packages/cli/
# pnpm keeps its store in /app (pnpm-workspace.yaml); node_modules holds hard links, so the
# store itself is dropped to keep the image small.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts \
    && rm -rf .pnpm-store .pnpm-cache .pnpm-state
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/hooks/dist packages/hooks/dist
COPY --from=build /app/packages/brain-mcp/dist packages/brain-mcp/dist
COPY --from=build /app/packages/machines/dist packages/machines/dist
COPY --from=build /app/packages/orchestrator/dist packages/orchestrator/dist
COPY --from=build /app/packages/adapters/dist packages/adapters/dist
COPY --from=build /app/packages/cli/dist packages/cli/dist
COPY --from=build /app/build/config build/config
# The factory brain: the CLI resolves it at /app/brain (override with APPTORIA_BRAIN_DIR).
COPY brain brain
RUN mkdir -p /data /projects && chown node:node /data /projects
USER node
VOLUME ["/data", "/projects"]
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "packages/cli/dist/main.js"]
CMD ["status"]
