# Build stage
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS builder
WORKDIR /app

# Copy package files
COPY package.json bun.lock tsconfig.json ./

# Install dependencies
RUN --mount=type=cache,target=/root/.bun/install/cache \
    bun install --frozen-lockfile

# Install Playwright browsers
RUN bunx --bun playwright install chromium --with-deps

# Copy proto files and generate types
COPY proto /app/proto
RUN bun run proto:generate

# Copy source code
COPY src /app/src

# Compile ahead of time to machine code with the proto files embedded. Type errors fail the build.
RUN bun compile --asset proto --outfile server ./src/index.ts

# Runtime stage
FROM debian:trixie-slim@sha256:faa19aad47c2bab02ff384beff2e98af8a452d6a089015a639b502e123d48979
WORKDIR /app

# Install Playwright system dependencies and grpc-health-probe.
# Bun and the Playwright CLI are only borrowed from the builder; they do not end up in the image.
RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \
    --mount=type=cache,target=/var/lib/apt/lists,sharing=locked \
    --mount=type=bind,from=builder,source=/app/node_modules,target=/tmp/node_modules \
    --mount=type=bind,from=builder,source=/usr/local/bin/bun,target=/usr/local/bin/bun \
    apt-get update && \
    apt-get install -y ca-certificates wget && \
    bun /tmp/node_modules/playwright/cli.js install-deps chromium && \
    wget -qO/usr/local/bin/grpc_health_probe https://github.com/grpc-ecosystem/grpc-health-probe/releases/download/v0.4.37/grpc_health_probe-linux-amd64 && \
    chmod +x /usr/local/bin/grpc_health_probe

# Copy Playwright browsers from builder
COPY --from=builder /root/.cache/ms-playwright /root/.cache/ms-playwright

# Copy the compiled application
COPY --from=builder /app/server .

# Expose gRPC port
EXPOSE 50051

# Start the application
CMD ["./server"]
