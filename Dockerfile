FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS deps
# Fail before installing native modules if a direct build uses the Mac host platform.
RUN test "$(dpkg --print-architecture)" = amd64 || { echo "Build with --platform linux/amd64" >&2; exit 1; }
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates nmap tshark snmp \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /ms-playwright \
  && npm ci

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json package-lock.json tsconfig.json next.config.ts postcss.config.mjs components.json ./
COPY src ./src
COPY public ./public
ARG BUILD_HEAP_MB=4096
# Compilation has no network access. Framework assets and fonts must already be present.
RUN --network=none start=$(date +%s) \
  && NODE_OPTIONS="--max-old-space-size=${BUILD_HEAP_MB}" npm run build \
  && echo "Offline application compile seconds $(( $(date +%s) - start ))"

FROM node:22-bookworm-slim@sha256:bb1bfa8eeb0ecbb463fc52f1b689d147b73f53cc57ab6cf0d22eb27504e27070 AS runner
LABEL org.opencontainers.image.title="Stewardess" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/Djclark079/stewardess"
COPY LICENSE /usr/share/doc/stewardess/LICENSE
WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN addgroup --system --gid 1001 nodejs
RUN adduser --system --uid 1001 --ingroup nodejs nextjs
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates wget gpg libcap2-bin nmap tshark snmp \
  && wget -q https://packages.microsoft.com/config/debian/12/packages-microsoft-prod.deb \
  && dpkg -i packages-microsoft-prod.deb \
  && rm packages-microsoft-prod.deb \
  && apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends powershell \
  && rm -rf /var/lib/apt/lists/*

COPY --from=deps /app/node_modules/playwright ./node_modules/playwright
COPY --from=deps /app/node_modules/playwright-core ./node_modules/playwright-core
COPY --from=deps /ms-playwright /ms-playwright

RUN DEBIAN_FRONTEND=noninteractive node node_modules/playwright/cli.js install-deps chromium \
  && if [ -x /usr/bin/dumpcap ]; then chgrp nodejs /usr/bin/dumpcap && chmod 750 /usr/bin/dumpcap && setcap cap_net_admin,cap_net_raw=eip /usr/bin/dumpcap; fi \
  && rm -rf /var/lib/apt/lists/*

# The standalone server and offline tools invoke Node directly.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx
RUN mkdir -p /run/steward-profiles && chown nextjs:nodejs /run/steward-profiles
RUN mkdir -p /app/.steward && chown -R nextjs:nodejs /app/.steward /ms-playwright

# Keep the browser and OS layers reusable across source-only rebuilds.
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY tools/profile-runner.mjs ./tools/profile-runner.mjs
COPY tools/offline-state.mjs ./tools/offline-state.mjs

USER nextjs
EXPOSE 3000 3001
HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 CMD wget -q -O /dev/null http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "server.js"]
