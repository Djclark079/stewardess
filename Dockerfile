FROM node:22-trixie-slim@sha256:da924ad3f63821db0b36c849e9bef925fed4201f7d6172944e6c9a2a95f84db2 AS deps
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

FROM node:22-trixie-slim@sha256:da924ad3f63821db0b36c849e9bef925fed4201f7d6172944e6c9a2a95f84db2 AS builder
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

FROM node:22-trixie-slim@sha256:da924ad3f63821db0b36c849e9bef925fed4201f7d6172944e6c9a2a95f84db2 AS runner
LABEL org.opencontainers.image.title="Stewardess" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.source="https://github.com/Djclark079/stewardess"
COPY LICENSE /usr/share/doc/stewardess/LICENSE
WORKDIR /app
ENV NODE_ENV=production
ENV HOSTNAME=0.0.0.0
ENV PORT=3000
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

RUN groupadd --system --gid 1001 nodejs && useradd --system --uid 1001 --gid nodejs --create-home --home-dir /home/nextjs --shell /usr/sbin/nologin nextjs
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y --no-install-recommends \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates libcap2-bin nmap tshark snmp \
  && node -e "fetch('https://packages.microsoft.com/config/debian/13/packages-microsoft-prod.deb').then(r=>{if(!r.ok)throw Error(r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync('packages-microsoft-prod.deb',Buffer.from(b)))" \
  && echo "d0c2f69250c6ce0d4c6220b142f999d039a3c560af7f980b943687d106ca8e38  packages-microsoft-prod.deb" | sha256sum -c - \
  && dpkg -i packages-microsoft-prod.deb \
  && rm packages-microsoft-prod.deb \
  && apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends powershell \
  && rm -rf /opt/microsoft/powershell/7/Modules/Microsoft.PowerShell.PSResourceGet \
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
RUN mkdir -p /app/.steward /run/steward-capture && chown -R nextjs:nodejs /app/.steward /run/steward-capture /ms-playwright

# Keep the browser and OS layers reusable across source-only rebuilds.
COPY --from=builder /app/public ./public
COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY src/lib/discovery/capture-worker.ts /usr/lib/stewardess/capture-worker.ts
COPY tools/profile-runner.mjs ./tools/profile-runner.mjs
COPY tools/offline-state.mjs ./tools/offline-state.mjs

USER nextjs
EXPOSE 3000 3001
HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health',{redirect:'error',signal:AbortSignal.timeout(8000)}).then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))"]
CMD ["node", "server.js"]
