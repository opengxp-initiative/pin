# Production server image: compiled JavaScript, production dependencies only, no browser, no TypeScript, no tsx.
# Node 26.13.1 (LTS) includes the November 2026 security fixes.
# Base pinned by digest. Bump procedure: docs/development/supply-chain.md.
ARG NODE_IMAGE=node:26.13.1-bookworm-slim@sha256:0042e17d232a87a2cd485be1da7900fca4d10a4ad11b29e9285da1d2e54798c9

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor/ink vendor/ink
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/content-crypto/package.json packages/content-crypto/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/privacy/package.json packages/privacy/package.json
COPY packages/runtime-pi/package.json packages/runtime-pi/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY scripts/check-pi-dependencies.mjs scripts/check-pi-dependencies.mjs
# No browser belongs in this image: it lives in deploy/Dockerfile.browser.
RUN npm ci --ignore-scripts && node scripts/check-pi-dependencies.mjs
COPY apps apps
COPY packages packages
COPY scripts scripts
COPY deploy/migrate.ts deploy/
COPY deploy/migrations deploy/migrations
COPY tsconfig.json ./
RUN npm run build --workspace apps/web && node scripts/build-server.mjs

FROM ${NODE_IMAGE}
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY vendor/ink vendor/ink
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/content-crypto/package.json packages/content-crypto/package.json
COPY packages/core/package.json packages/core/package.json
COPY packages/privacy/package.json packages/privacy/package.json
COPY packages/runtime-pi/package.json packages/runtime-pi/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY scripts/check-pi-dependencies.mjs scripts/check-pi-dependencies.mjs
RUN npm ci --omit=dev --ignore-scripts && node scripts/check-pi-dependencies.mjs && npm cache clean --force \
  # The runtime never needs a package manager; the base image's bundled npm carries its own vulnerable copies.
  && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
     /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
# Pick up Debian security fixes released after the pinned base digest.
RUN apt-get update && apt-get upgrade -y --no-install-recommends && rm -rf /var/lib/apt/lists/*
COPY --from=build /app/dist dist
COPY --from=build /app/apps/web/dist apps/web/dist
COPY deploy/migrations deploy/migrations
COPY deploy/demo-fixtures deploy/demo-fixtures
# TCP forwarder for the compose `ingress` service (no build step; node:net only).
COPY deploy/ingress-forward.mjs deploy/ingress-forward.mjs
RUN mkdir -p /data/artifacts /data/anchors && chown -R node:node /data
USER node
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD ["node","-e","fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]
CMD ["node","dist/apps/server/src/index.js"]
# Maintenance entry points in the same image:
#   node dist/deploy/migrate.js
#   node dist/scripts/demo-seed.js --target env
#   node dist/scripts/qualify-installation.js --url http://127.0.0.1:3300 --user <admin>   (docs/qualification/iq-oq.md)
