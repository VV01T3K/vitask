# vitask on one machine: Cloudflare's workerd with the Worker, the web app and, on a volume, everyone's data.
FROM node:24.24.0-bookworm-slim AS build
RUN corepack enable
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile --filter "@vitask/web..." --filter "@vitask/worker..." \
  && pnpm --filter @vitask/web build \
  && pnpm --filter @vitask/worker bundle \
  && mkdir /data

FROM cloudflare/workerd:1.20261223.1@sha256:157a3e0a2cef88b7063c296d035cbdad28616ddd9451fe66656a89cfb1a9a112
COPY --from=build /app/apps/worker/dist/worker.js /app/deploy/wrangler.jsonc /app/
COPY --from=build /app/apps/worker/public /app/public
COPY --from=build --chown=65532:65532 /data /data
VOLUME /data
# Optional settings; empty means the default (apps/worker/src/env.ts).
ENV COACH_MODEL="" DAILY_TOKEN_BUDGET="" MAX_SESSION_MINUTES="" MIN_TIMER_INTERVAL_SECONDS=""
# D1 and static assets are still behind --experimental in workerd.
CMD ["--experimental", "--data-dir=/data"]
