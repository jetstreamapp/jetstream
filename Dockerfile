# syntax = docker/dockerfile:1

ARG NODE_VERSION=24.22.3
ARG ENVIRONMENT=production

FROM node:${NODE_VERSION}-slim AS base

# App lives here
WORKDIR /app

# Set production environment.
ENV NODE_ENV=production
ARG PNPM_VERSION=12.26.0
# The image runs as `node`, but pnpm is installed here as root. Corepack keeps what it prepares in the home of the
# user that ran it, and pnpm fetches its native binary the first time it runs, so without a shared location and a
# first run at build time the `node` user would have to download pnpm when the container starts (which fails with
# no egress or a read-only filesystem).
ENV COREPACK_HOME=/usr/local/share/corepack
RUN corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate && pnpm --version

# Throw-away build stage to reduce size of final image
FROM base AS build

# CI=true tells pnpm to skip the interactive confirmation prompt when it needs
# to purge node_modules between installs (otherwise it aborts with
# ERR_PNPM_ABORTED_REMOVE_MODULES_DIR_NO_TTY). Scoped to the build stage so
# the runtime image doesn't inherit CI semantics.
ENV CI=true

# Install packages needed to build node modules
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y build-essential node-gyp openssl pkg-config python-is-python3

# Install node modules. Workspace members (apps/docs, apps-sfdx) declared in
# pnpm-workspace.yaml must be present on disk for `--frozen-lockfile` to
# resolve them — otherwise pnpm rejects the install. Their package.json files
# are copied here so the install stage can operate in workspace mode and
# honor the overrides recorded in the lockfile. --ignore-scripts skips the
# root preinstall (package-manager check, irrelevant here since we're
# explicitly pnpm) and postinstall (prisma generate, which is done in its
# own step below after the schema is copied in).
COPY --link package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY --link apps/docs/package.json ./apps/docs/
COPY --link apps-sfdx/package.json ./apps-sfdx/
RUN pnpm install --frozen-lockfile --prod=false --ignore-scripts

# Generate Prisma Client. prisma.config.ts requires JETSTREAM_POSTGRES_DBURI
# via prisma's strict `env()` helper, but `prisma generate` doesn't actually
# connect — a dummy placeholder is enough to satisfy the config loader.
COPY --link prisma ./prisma/
COPY --link prisma.config.ts ./
RUN JETSTREAM_POSTGRES_DBURI=postgres://placeholder pnpm db:generate

# Copy application code
COPY --link . .

# Build application
RUN pnpm build:core && \
    pnpm build:landing && \
    # Replace dependencies with only the ones required by API
    pnpm scripts:replace-deps && \
    rm -rf .nx

# Reinstall with only the dependencies kept above. The lockfile no longer matches
# the trimmed package.json, so it cannot be frozen, but every direct version is
# exact and pnpm keeps the transitive versions the lockfile already has.
# `--filter .` leaves out the docs and sfdx workspace members. `--ignore-scripts`
# skips the root lifecycle scripts; the rebuild then fetches the engine that
# `prisma migrate deploy` needs, so the container does not download it at startup.
RUN pnpm install --prod --no-frozen-lockfile --ignore-scripts --filter . && \
    pnpm rebuild @prisma/engines

# Final stage for app image
FROM base

# Install packages needed for deployment
RUN apt-get update -qq && \
    apt-get install --no-install-recommends -y openssl && \
    rm -rf /var/lib/apt/lists /var/cache/apt/archives

# Copy built application
COPY --from=build --chown=node:node /app /app

# Run as the unprivileged user that ships with the node image
USER node

# Start the server by default, this can be overwritten at runtime
EXPOSE 3333
CMD [ "node", "--enable-source-maps", "dist/apps/api/main.js" ]
