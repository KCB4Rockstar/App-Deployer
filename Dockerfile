# The dashboard's image: API, built web app and the agent binaries it hands out, one process on one port (agents
# connect on it too). Built by .github/workflows/image.yml from a version tag; deployed by App Deployer itself as the
# app in deployer.json. See docs/SELF-HOSTING.md.

# The agent binaries servers download from the dashboard (apps/agent/bin).
FROM golang:1.24 AS agent
WORKDIR /src
COPY apps/agent/ ./
RUN make build

FROM node:24-slim
ARG VERSION=dev
RUN npm install -g pnpm@12.25.1 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile
COPY packages packages
COPY apps/api apps/api
COPY apps/web apps/web
# The app guide is built into the web app (Settings → Apps → App guide).
COPY docs/APP-GUIDE.md docs/
RUN pnpm --filter @deployer/web build
COPY apps/agent/install.sh apps/agent/install.ps1 apps/agent/
COPY --from=agent /src/bin apps/agent/bin

WORKDIR /app/apps/api
# AGENT_PORT=0: the agent endpoint on the same port as everything else. PORT is set by the agent on a local server.
ENV NODE_ENV=production HOST=0.0.0.0 PORT=4100 AGENT_PORT=0 APP_VERSION=${VERSION}
EXPOSE 4100
CMD ["node", "--import", "tsx", "src/index.ts"]
