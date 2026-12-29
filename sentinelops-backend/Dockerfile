# syntax=docker/dockerfile:1.7
# SentinelOps Node.js backend. One image, three roles chosen by SENTINELOPS_ROLE: api | worker | all.
# Migrations run as a one-shot container: `node dist/db/migrate.js` (see docker-compose.yml, service "migrate").
#
# Optional build secret "ca" (a PEM bundle) is trusted during `npm ci` only, for builds behind a TLS-inspecting proxy:
#   docker build --secret id=ca,src=/path/to/ca.pem .
# It is never copied into the image.

# ---- build ----
FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=secret,id=ca,required=false \
    NODE_EXTRA_CA_CERTS=/run/secrets/ca npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json prisma.config.ts ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build && npm prune --omit=dev --no-audit --no-fund

# ---- runtime ----
FROM node:22-alpine
ENV NODE_ENV=production \
    UV_THREADPOOL_SIZE=8 \
    SERVER_PORT=8080
WORKDIR /app
COPY --from=build --chown=node:node /app/package.json /app/prisma.config.ts ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
COPY --from=build --chown=node:node /app/prisma ./prisma
USER node
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=5 \
  CMD wget -qO- http://127.0.0.1:${SERVER_PORT}/actuator/health/liveness >/dev/null || exit 1
# node is PID 1's child via tini-like exec; SIGTERM triggers the application's graceful shutdown.
ENTRYPOINT ["node", "dist/main.js"]
