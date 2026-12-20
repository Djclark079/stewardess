FROM ubuntu:26.04@sha256:a8417def3fc37c2d8cf513fe69ef871d415a45a27847779fae461c5047710edd AS ubuntu
RUN test "$(dpkg --print-architecture)" = amd64

FROM ubuntu AS ws
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
    ca-certificates curl cmake ninja-build gcc g++ flex bison python3 python3-ply pkg-config xz-utils \
    libc-ares-dev libglib2.0-dev libpcap-dev libgcrypt20-dev libpcre2-dev libgnutls28-dev liblua5.4-dev \
    liblz4-dev libzstd-dev libsnappy-dev libnghttp2-dev libnghttp3-dev libssh-dev libxml2-dev libkrb5-dev \
    libbrotli-dev zlib1g-dev libmaxminddb-dev libsmi2-dev libcap-dev libspeexdsp-dev libspandsp-dev \
    libopus-dev libbcg729-dev libminizip-dev libsystemd-dev libnl-genl-3-dev libnl-route-3-dev \
    libxxhash-dev liblzma-dev libngtcp2-dev libgnutls-dane0 libzip-dev libcap2-bin

# Update together using the signed upstream manifest. See docs/stewardess/TSHARK.md.
RUN version=4.6.11 \
    && sha=e6a0bc60dea54c49454b2b9eba3098410f5a36885660a93a6eecbc9296223cca \
    && curl -fsSL --retry 3 "https://www.wireshark.org/download/src/wireshark-$version.tar.xz" -o /ws.tar.xz \
    && echo "$sha  /ws.tar.xz" | sha256sum -c - \
    && echo "$version" > /version && mkdir /src && tar xf /ws.tar.xz -C /src --strip-components=1
RUN --network=none cmake -G Ninja -S /src -B /b -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX=/usr \
    -DBUILD_wireshark=OFF -DBUILD_stratoshark=OFF -DENABLE_QT=OFF -DBUILD_tests=OFF \
    -DCMAKE_C_FLAGS_RELEASE='-O2 -DNDEBUG -g0' \
    && cmake --build /b -j3 && DESTDIR=/out cmake --install /b --strip

# Resolve the runtime libraries of the executables and dynamically loaded dissectors.
RUN --network=none set -e; mkdir -p /out/DEBIAN /out/usr/share/doc/tshark; \
    cp /src/COPYING /out/usr/share/doc/tshark/copyright; \
    find /out/usr -type f \( -name '*.so*' -o -executable \) -print0 \
    | xargs -0 env LD_LIBRARY_PATH=/out/usr/lib:/out/usr/lib/x86_64-linux-gnu ldd 2>/dev/null > /links || test -s /links; \
    ! grep -q '=> not found' /links || exit 1; \
    awk '$2=="=>" && $3 ~ /^\/(usr\/)?lib/ {print $3}' /links | sort -u | xargs -r realpath \
    | sort -u | xargs dpkg-query -S | cut -d: -f1 | sort -u | paste -sd, > /depends; \
    grep -q libpcap /depends; \
    printf '%s\n' 'Package: tshark' 'Source: wireshark' "Version: $(cat /version)-0local1" \
    'Architecture: amd64' 'Maintainer: Stewardess' 'Description: Upstream Wireshark CLI build' \
    "Depends: $(cat /depends)" > /out/DEBIAN/control; \
    dpkg-deb -Zgzip -z1 --build /out /tshark.deb

FROM scratch AS tshark-source
COPY --from=ws /ws.tar.xz /version /

FROM node:26-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e AS upstream
FROM ubuntu AS osbase
# Use the pinned upstream Node distribution, never the host's native modules.
COPY --from=upstream /usr/local/ /usr/local/
RUN --mount=type=bind,from=ws,source=/tshark.deb,target=/tshark.deb \
    rm -f /usr/bin/pebble && apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       libstdc++6 ca-certificates gnu-coreutils rust-coreutils /tshark.deb \
    && ldconfig && tshark -v && node -v && test ! -e /usr/bin/pebble \
    && rm -rf /var/lib/apt/lists/*

FROM osbase AS deps
# Fail before installing native modules if a direct build uses the Mac host platform.
RUN test "$(dpkg --print-architecture)" = amd64 || { echo "Build with --platform linux/amd64" >&2; exit 1; }
WORKDIR /app
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY package.json package-lock.json ./
COPY scripts ./scripts
RUN apt-get update \
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates nmap snmp \
  && rm -rf /var/lib/apt/lists/* \
  && mkdir -p /ms-playwright \
  && npm ci

FROM osbase AS builder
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

FROM osbase AS runner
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
  && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates libcap2-bin nmap snmp \
  && node -e "fetch('https://packages.microsoft.com/config/ubuntu/26.04/packages-microsoft-prod.deb').then(r=>{if(!r.ok)throw Error(r.status);return r.arrayBuffer()}).then(b=>require('fs').writeFileSync('packages-microsoft-prod.deb',Buffer.from(b)))" \
  && echo "b2e7c6b9328e0c6a68bfe5d0045be90ceb192b32e0ca906c6c529b9012726f39  packages-microsoft-prod.deb" | sha256sum -c - \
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
  && apt-get purge -y xvfb xserver-common \
  && chgrp nodejs /usr/bin/dumpcap && chmod 750 /usr/bin/dumpcap \
  && setcap cap_net_admin,cap_net_raw=eip /usr/bin/dumpcap \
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
