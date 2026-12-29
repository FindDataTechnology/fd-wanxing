# syntax=docker/dockerfile:1
# ── fd-wanxing services image (add-facade-extraction 3.1) ────────────────────
#
# One image, two entries (build-arg SERVICE): the extracted wanxing facade and
# the fleet observer. Same shape as paas's platform image — multi-stage,
# builder compiles better-sqlite3, runtime carries the product only.
#
#   docker build --build-arg SERVICE=facade  -t wanxing-facade .
#   docker build --build-arg SERVICE=observer -t fleet-observer .

ARG BASE_IMAGE=node:22-bookworm-slim
# China-mirror opt-in (empty default: the GHA runner is US-based — see
# paas repo docs/IMAGE-RELEASE.md Dockerfile rules; Jenkins passes APT_MIRROR
# on the China build host).

FROM ${BASE_IMAGE} AS builder
ARG APT_MIRROR=""
RUN if [ -n "$APT_MIRROR" ]; then sed -i "s|deb.debian.org|$APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends python3 make g++ \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-fund --no-audit
COPY services ./services
COPY lib ./lib
COPY scripts/sql ./scripts/sql

FROM ${BASE_IMAGE} AS runtime
ARG APT_MIRROR=""
RUN if [ -n "$APT_MIRROR" ]; then sed -i "s|deb.debian.org|$APT_MIRROR|g" /etc/apt/sources.list.d/debian.sources; fi \
    && apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV NODE_ENV=production
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/services ./services
COPY --from=builder /app/lib ./lib
COPY --from=builder /app/scripts/sql ./scripts/sql

# 构建期防漏：lib 模块与 scripts/sql DDL 被 services 运行时以相对路径引用
# （../../lib/pg-sync.js、../../scripts/sql/*.sql 等），COPY 漏目录要到 pod 启动
# 才 ERR_MODULE_NOT_FOUND / ENOENT。这里在镜像内断言全部 pg 模块入口可解析、
# 三份 DDL 存在且非空；缺任一文件 build 即失败。
RUN node -e 'const fs=require("fs"); for (const f of ["./lib/pg-sync.js","./lib/pg-env.js","./lib/pg-sync-worker.js","./lib/pg-sync-result.js","./lib/pgcopy.js"]) require.resolve(f); for (const f of ["./scripts/sql/wanxing-facade.sql","./scripts/sql/fleet-observer.sql","./scripts/sql/fleet-stats.sql"]) { const s=fs.statSync(f); if(!s.isFile()||s.size===0) throw new Error("missing/empty "+f); }'

# The shared data root (wanxing.db / fleet-events.db) — mount a volume here.
ENV WANXING_DATA_ROOT=/data FLEET_DATA_ROOT=/data
RUN mkdir -p /data

ARG SERVICE=facade
# Optional: bake a published FACET CLI into the image for SERVICE=fleet-runner.
# Empty default keeps existing facade/observer builds unchanged; pass a published
# version once the fleet CLI package is released.
ARG FACET_CLI_VERSION=""
RUN if [ -n "$FACET_CLI_VERSION" ]; then npm install -g --no-fund --no-audit "@finddatatechnology/facet@${FACET_CLI_VERSION}"; fi

ENV FLEET_ENTRY=${SERVICE}
CMD ["sh", "-c", "case \"$FLEET_ENTRY\" in facade) exec node services/wanxing-facade/index.js;; observer) exec node services/fleet-observer/index.js;; fleet-runner) exec node services/fleet-runner/index.mjs;; *) echo \"unknown SERVICE=$FLEET_ENTRY\"; exit 2;; esac"]
