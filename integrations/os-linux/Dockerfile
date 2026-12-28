FROM oven/bun:1.3.14-slim AS build
WORKDIR /build
COPY package.json bun.lock ./
RUN bun install --ignore-scripts --frozen-lockfile
COPY tsconfig.json ./
COPY src src
COPY packages packages
RUN bun run build:cli

FROM oven/bun:1.3.14-slim AS identity
WORKDIR /app
COPY --from=build /build/dist/bundle dist/bundle
COPY --from=build /build/node_modules node_modules
COPY package.json ./
COPY bin/ravi bin/ravi
ENV RAVI_STATE_DIR=/state RAVI_WORKSPACE=/tmp/workspace HOME=/tmp
USER 1000:1000
ENTRYPOINT ["/app/bin/ravi", "bridge"]

FROM oven/bun:1.3.14-slim AS web
WORKDIR /app
COPY integrations/os-linux/serve.ts ./
USER 1000:1000
ENTRYPOINT ["bun", "--no-install", "--no-env-file", "serve.ts"]
