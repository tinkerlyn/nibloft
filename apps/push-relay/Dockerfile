# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS build
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
RUN npm install -g "$(node -p "require('./package.json').packageManager")"
COPY apps/push-relay/package.json apps/push-relay/
COPY packages/mobile-push-contract/package.json packages/mobile-push-contract/
RUN pnpm install --frozen-lockfile
COPY apps/push-relay/src apps/push-relay/src
COPY packages/mobile-push-contract/src packages/mobile-push-contract/src
COPY LICENSE NOTICE.md ./
RUN pnpm --filter @nibloft/push-relay deploy --prod --legacy /out \
 && cp LICENSE NOTICE.md /out/

FROM node:22-bookworm-slim
LABEL org.opencontainers.image.title="Nibloft push relay" \
      org.opencontainers.image.source="https://github.com/tinkerlyn/nibloft" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
ENV NODE_ENV=production PUSH_RELAY_CONFIG=/run/relay/config.json
WORKDIR /app
COPY --from=build /out /app
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
USER node
VOLUME /data
CMD ["node", "--import", "tsx", "src/index.ts"]
