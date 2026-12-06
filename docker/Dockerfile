FROM node:22.14.0-bookworm-slim AS base

ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.24.0 --activate

WORKDIR /ts-drp

# The root postinstall builds every workspace package, and a package's build compiles against its
# devDependencies (worker-host's listed worker entry imports @ts-drp/canonical and @ts-drp/compaction,
# which stay devDependencies: the package itself has no runtime dependencies). So the build stage
# installs everything, then drops the devDependencies; the image carries only production packages.
FROM base AS build
ENV CI=true
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm prune --prod --ignore-scripts

FROM base
COPY --from=build /ts-drp /ts-drp
RUN chmod +x /ts-drp/docker/entrypoint.sh

ENTRYPOINT ["/bin/bash", "/ts-drp/docker/entrypoint.sh"]
