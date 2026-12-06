FROM node:22.14.0-bookworm-slim AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.24.0 --activate

WORKDIR /ts-drp

# The root postinstall builds every workspace package, and a package's build compiles against its
# devDependencies (worker-host's listed worker entry imports @ts-drp/canonical and @ts-drp/compaction,
# which stay devDependencies: the package itself has no runtime dependencies). So the build stage
# installs everything, then reinstalls with --prod: devDependencies are unlinked and, with no orphan cache, removed from
# the virtual store (`pnpm prune` is not used: in a workspace it empties every package's node_modules). --ignore-scripts
# keeps the built tree (the root postinstall would rebuild without devDependencies); native builds are already in place.
FROM base AS build
ENV CI=true
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm install --prod --frozen-lockfile --offline --ignore-scripts --config.modules-cache-max-age=0

FROM base
COPY --from=build /ts-drp /ts-drp
RUN chmod +x /ts-drp/docker/entrypoint.sh

ENTRYPOINT ["/bin/bash", "/ts-drp/docker/entrypoint.sh"]
