# syntax=docker/dockerfile:1.7

# Railway templates/config-as-code expose a Dockerfile path but not a Docker
# target-stage field. This Dockerfile is the template-safe private reference
# service image: its final stage is the reference runtime, so a Railway Template
# can select it directly without a manual "Target Stage" setting.
#
# Keep the dependency/reference stages in sync with deploy/docker/Dockerfile —
# see that file's own header comment for the full pdpp -> data-connect path
# translation (pnpm workspaces; reference-implementation/vendor/*
# instead of packages/*).

ARG NODE_VERSION=24.22.1-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205

FROM node:${NODE_VERSION} AS base

ENV NEXT_TELEMETRY_DISABLED=1

WORKDIR /app

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl g++ make python3 \
  && rm -rf /var/lib/apt/lists/*

FROM base AS deps

# pnpm comes from Corepack at the version the root package.json pins in
# "packageManager", so the image and CI install with the same pnpm. This lives
# in `deps`, not `base`, so the browser layers do not rebuild when only
# package.json changes.
COPY package.json /tmp/package-manager/package.json
RUN cd /tmp/package-manager && corepack enable && pnpm --version \
  && rm -rf /tmp/package-manager

ENV PATCHRIGHT_SKIP_BROWSER_DOWNLOAD=1 \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/collector-runtime/package.json packages/collector-runtime/package.json
COPY packages/connector-protocol/package.json packages/connector-protocol/package.json
COPY packages/local-collector/package.json packages/local-collector/package.json
COPY packages/polyfill-connectors/package.json packages/polyfill-connectors/package.json
COPY reference-implementation/package.json reference-implementation/package.json
COPY reference-implementation/vendor/brand/package.json reference-implementation/vendor/brand/package.json
COPY reference-implementation/vendor/brand-react/package.json reference-implementation/vendor/brand-react/package.json
COPY reference-implementation/vendor/cli/package.json reference-implementation/vendor/cli/package.json
COPY reference-implementation/vendor/display/package.json reference-implementation/vendor/display/package.json
COPY reference-implementation/vendor/list-envelope/package.json reference-implementation/vendor/list-envelope/package.json
COPY reference-implementation/vendor/mcp-server/package.json reference-implementation/vendor/mcp-server/package.json
COPY reference-implementation/vendor/operator-ui/package.json reference-implementation/vendor/operator-ui/package.json
COPY reference-implementation/vendor/read-core/package.json reference-implementation/vendor/read-core/package.json
# reference-implementation depends on @pdpp/reference-contract and
# @pdpp/polyfill-connectors via `file:./vendor/*.tgz` (Move B's interim,
# pre-registry-publish pin — see reference-implementation/vendor/README.md).
# pnpm resolves and unpacks these tarballs during install, so they must be
# present before the manifest-only install below runs.
COPY reference-implementation/vendor/*.tgz reference-implementation/vendor/
# The root devDependency data-connectors-legacy-installer is a vendored
# tarball (see vendor/data-connectors-legacy-installer.md); the full install
# below resolves it, so it must be present too.
COPY vendor/data-connectors-legacy-installer-*.tgz vendor/
# @opendatalabs/data-connectors-tools is vendored the same way
# (see vendor/data-connectors-tools.md).
COPY vendor/data-connectors-tools-*.tgz vendor/
# pnpm-workspace.yaml names these patches, so the install needs them.
COPY patches/ patches/

# --frozen-lockfile installs exactly what pnpm-lock.yaml records, including
# devDependencies (the vendored @opendatalabs/data-connectors-tools tarball).
# --ignore-scripts here for the same reason as the Patchright env vars: native
# rebuilds happen explicitly below, not against a manifest-only skeleton.
RUN pnpm install --frozen-lockfile --ignore-scripts \
  && pnpm rebuild better-sqlite3 esbuild onnxruntime-node protobufjs

FROM deps AS source

COPY . .

# mcp-server ships as dist/-built output (not source-resolved), and depends on
# both vendor/cli and vendor/read-core (also dist/-built) -- mcp-server's own
# build script builds cli first, but not read-core, so that one needs its own
# explicit build step. See deploy/docker/Dockerfile's own `source` stage for
# the confirmed-live crash this avoids.
RUN pnpm --dir packages/connector-protocol run build \
  && pnpm --dir packages/collector-runtime run build \
  && pnpm --dir reference-implementation/vendor/read-core run build \
  && pnpm --dir reference-implementation/vendor/mcp-server run build

FROM base AS reference

ARG PDPP_REFERENCE_REVISION=unknown

# PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT is baked in because this
# image is deployed exclusively through railway.reference.json, which commits
# restartPolicyType=ON_FAILURE for this exact service — a real supervisor
# restart on the fail-stop the flag asserts. If this stage is ever deployed
# through a path with no restart policy, that deployment is the truthful gap
# to fix, not this flag.
ENV NODE_ENV=production \
    PDPP_OWNER_AUTH_REQUIRED=1 \
    AS_PORT=7662 \
    RS_PORT=7663 \
    PDPP_RS_URL=http://127.0.0.1:7663 \
    PDPP_EMBEDDING_DOWNLOAD_ALLOWED=0 \
    PDPP_REFERENCE_OPERATIONAL_DEFAULTS=1 \
    PDPP_LOCAL_TRANSFORMER_SUPERVISOR_RESTART_CONTRACT=1 \
    PDPP_DATA_DIR=/var/lib/pdpp \
    PDPP_REFERENCE_REVISION=${PDPP_REFERENCE_REVISION}

# The server's identity file (the key a paired desktop trusts) lives in
# PDPP_DATA_DIR. Without a volume here it sits in the container's own layer and is
# lost on every redeploy, and the server then refuses to start, because the database
# remembers the identity (deploy/server-identity.md). Keep the folder on a volume.
RUN mkdir -p /var/lib/pdpp

# The source stage's node_modules already resolves collector-runtime and
# connector-protocol to real, built dist/ output (via workspace symlinks) —
# retain that full tree rather than a manifest-only overlay (mirrors
# deploy/docker/Dockerfile's `reference` stage).
COPY --from=source /app /app

# No VOLUME line: Railway attaches a volume in the service settings, not in the Dockerfile.
# Attach one at /var/lib/pdpp (deploy/railway/README.md).

EXPOSE 7662 7663

# --import tsx, not plain `node`: see deploy/docker/Dockerfile's own `reference`
# stage comment for why (the vendored @pdpp/polyfill-connectors dependency
# ships raw TypeScript under node_modules, and Node refuses to strip types
# there by policy).
CMD ["sh", "-c", "export AS_PORT=\"${PORT:-${AS_PORT:-7662}}\"; export PDPP_RS_URL=\"${PDPP_RS_URL:-http://127.0.0.1:${RS_PORT:-7663}}\"; exec node --import tsx reference-implementation/server/index.ts"]
