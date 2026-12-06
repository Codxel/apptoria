# Orchestrator image. Phase 1 runs the same code locally; phase 2 runs this image in the cloud.
# Configuration comes only from environment variables (see .env.example).

FROM node:22-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/adapters/package.json packages/adapters/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

FROM node:22-slim AS runtime
WORKDIR /app
RUN corepack enable
ENV NODE_ENV=production \
    APPTORIA_HOME=/data \
    APPTORIA_PROJECTS_DIR=/projects
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/core/package.json packages/core/
COPY packages/adapters/package.json packages/adapters/
COPY packages/cli/package.json packages/cli/
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
COPY --from=build /app/packages/core/dist packages/core/dist
COPY --from=build /app/packages/adapters/dist packages/adapters/dist
COPY --from=build /app/packages/cli/dist packages/cli/dist
COPY --from=build /app/build/config build/config
RUN mkdir -p /data /projects && chown node:node /data /projects
USER node
VOLUME ["/data", "/projects"]
ENTRYPOINT ["node", "--disable-warning=ExperimentalWarning", "packages/cli/dist/main.js"]
CMD ["status"]
