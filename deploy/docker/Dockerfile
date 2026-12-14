# The whole puffle eve app as one image. Build from the repo root:
#   docker build -f deploy/docker/Dockerfile -t puffle .
#
# The durable workflow world is compiled into the server manifest, so it is a
# build arg (default: postgres, the production self-host world). Model and
# credential env vars are read at runtime; see docker-compose.yml.
ARG NODE_IMAGE=node:24-bookworm-slim
FROM ${NODE_IMAGE}

WORKDIR /app

# Runtime deps + docker CLI so the sandbox backend can drive a docker engine
# through a mounted /var/run/docker.sock.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git docker.io unzip util-linux \
  && rm -rf /var/lib/apt/lists/*

# Published bun-v1.3.11/SHASUMS256.txt, checked before executing the binary.
ARG TARGETARCH
RUN case "$TARGETARCH" in \
      amd64) arch=x64; checksum=8611ba935af886f05a6f38740a15160326c15e5d5d07adef966130b4493607ed ;; \
      arm64) arch=aarch64; checksum=d13944da12a53ecc74bf6a720bd1d04c4555c038dfe422365356a7be47691fdf ;; \
      *) echo "unsupported Bun architecture" >&2; exit 1 ;; \
    esac \
    && curl --fail --location --proto '=https' --tlsv1.2 --retry 3 \
      "https://github.com/oven-sh/bun/releases/download/bun-v1.3.11/bun-linux-${arch}.zip" -o /tmp/bun.zip \
    && printf '%s  /tmp/bun.zip\n' "$checksum" | sha256sum --check --strict \
    && unzip -q /tmp/bun.zip -d /tmp/bun \
    && install -m 0755 "/tmp/bun/bun-linux-${arch}/bun" /usr/local/bin/bun \
    && ln -s bun /usr/local/bin/bunx \
    && rm -rf /tmp/bun /tmp/bun.zip

# Direct Codex is opt-in. Production builders provide a pinned release URL and
# its published sha256; the build fails instead of accepting a drifting binary.
ARG PUFFLE_CODEX_RELEASE_URL=""
ARG PUFFLE_CODEX_RELEASE_SHA256=""
RUN if [ -n "$PUFFLE_CODEX_RELEASE_URL" ]; then \
      test -n "$PUFFLE_CODEX_RELEASE_SHA256"; \
      curl --fail --location --proto '=https' --tlsv1.2 "$PUFFLE_CODEX_RELEASE_URL" -o /usr/local/bin/codex; \
      echo "$PUFFLE_CODEX_RELEASE_SHA256  /usr/local/bin/codex" | sha256sum --check --strict; \
      chmod 0755 /usr/local/bin/codex; \
    fi

COPY package.json package-lock.json ./
COPY packages ./packages
# patch-package runs inside both `npm ci` postinstall steps, so the patches
# must already be in the image or the installed eve copy stays unpatched.
COPY patches ./patches
RUN npm ci

COPY vendor/executor ./vendor/executor
# The SDK bundle is committed and source-checked in CI. The runner additionally
# needs the vendored workerd dependencies at runtime; no .git enters the image.
RUN npm run vendor:install --prefix packages/executor

COPY console/package.json console/package-lock.json ./console/
COPY scripts/apply-console-runtime-patches.mjs ./scripts/apply-console-runtime-patches.mjs
RUN npm ci --prefix console

COPY . .

ARG EVE_WORKFLOW_WORLD=@workflow/world-postgres
ENV EVE_WORKFLOW_WORLD=${EVE_WORKFLOW_WORLD}
# After a crash, a restarted container replays each in-flight step only once
# the dead process's step ownership lease runs out. The workflow default (860
# seconds) is sized for Vercel's function limit and left self-hosted runs
# stalled for over 14 minutes. This image runs one instance, where a live
# process never runs the same step twice, so a short lease is safe. Raise it
# above your longest step before running several instances on one database.
ENV WORKFLOW_INLINE_OWNERSHIP_LEASE_SECONDS=60

ARG PUFFLE_AUTH_PROVIDER=selfhost
ARG NEXT_PUBLIC_PUFFLE_AUTH_PROVIDER=selfhost
ARG PUFFLE_SINGLE_TENANT=1
ARG PUFFLE_DEV_SANDBOX=justbash
ARG PUFFLE_MOCK_MODEL=""
ENV PUFFLE_AUTH_PROVIDER=${PUFFLE_AUTH_PROVIDER}
ENV NEXT_PUBLIC_PUFFLE_AUTH_PROVIDER=${NEXT_PUBLIC_PUFFLE_AUTH_PROVIDER}
ENV PUFFLE_SINGLE_TENANT=${PUFFLE_SINGLE_TENANT}
ENV PUFFLE_DEV_SANDBOX=${PUFFLE_DEV_SANDBOX}
ENV PUFFLE_MOCK_MODEL=${PUFFLE_MOCK_MODEL}
# The external-runtime setting disables Next's automatic Eve spawn. Nitro
# mounts the separately supervised runtime at the expected rewrite prefix.
ENV NITRO_APP_BASE_URL=/_eve_internal/eve
ENV EVE_NEXT_PRODUCTION_ORIGIN=http://127.0.0.1:4274
# Queue deliveries must include Nitro's mount instead of following its redirect.
ENV WORKFLOW_LOCAL_BASE_URL=http://127.0.0.1:4274/_eve_internal/eve

# No sandbox backend exists during the image build; templates are prewarmed
# by the entrypoint on first start instead.
# The eve runtime first: `next start` proxies /eve/v1/* to the built server.
# `eve build` evaluates agent.ts, which requires the control-plane variable to
# be present; it never connects, so any value satisfies the check and nothing
# is baked into the image.
ARG CONTROL_PLANE_POSTGRES_URL="postgres://build:build@localhost/build"
RUN CONTROL_PLANE_POSTGRES_URL=${CONTROL_PLANE_POSTGRES_URL} \
    EVE_SKIP_SANDBOX_PREWARM=1 npm run build

# The support address is inlined into the console bundle too; empty keeps the
# puffle.ai default in console/src/lib/support-email.ts. Self-host also reads
# PUFFLE_SUPPORT_EMAIL at runtime, so a published image needs no rebuild.
ARG NEXT_PUBLIC_PUFFLE_SUPPORT_EMAIL=""
ENV NEXT_PUBLIC_PUFFLE_SUPPORT_EMAIL=${NEXT_PUBLIC_PUFFLE_SUPPORT_EMAIL}
RUN CONTROL_PLANE_POSTGRES_URL=${CONTROL_PLANE_POSTGRES_URL} \
    npm run build --prefix console

ENV PORT=2000
EXPOSE 2000

ENTRYPOINT ["deploy/docker/entrypoint.sh"]
