# syntax=docker/dockerfile:1
# Single Nibloft image: Fastify API + built web interface. Data in /data.

FROM node:26-bookworm-slim AS build
WORKDIR /src
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json tsconfig.base.json ./
# Node 25+ no longer ships corepack: pnpm is installed with npm, at the version package.json names.
RUN npm install -g "$(node -p "require('./package.json').packageManager")"
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/surface/package.json packages/surface/
COPY packages/mobile-push-contract/package.json packages/mobile-push-contract/
RUN pnpm install --frozen-lockfile
COPY . .
# The server reads only the journal and the SQL files of its migrations (the snapshots are for writing new ones), and
# nothing reads the source maps and type declarations of the installed packages: neither goes into the image.
RUN pnpm build \
 && pnpm --filter @nibloft/server deploy --prod --legacy /out \
 && rm -rf /out/src /out/test /out/scripts /out/build.mjs /out/drizzle.config.ts /out/tsconfig.json /out/vitest.config.ts /out/dist \
 && cp -r apps/server/dist apps/server/migrations CHANGELOG.md LICENSE NOTICE.md /out/ \
 && rm /out/migrations/meta/*_snapshot.json \
 && find /out/node_modules -type f \( -name '*.map' -o -name '*.d.ts' -o -name '*.d.mts' -o -name '*.d.cts' \) -delete \
 && cp -r apps/web/dist /out/web \
 && node scripts/third-party-notices.mjs /out/THIRD-PARTY-NOTICES.txt /out \
 && cp /out/THIRD-PARTY-NOTICES.txt /out/web/ \
 && sed 's/\r$//' docker/entrypoint.sh > /out/entrypoint.sh

FROM node:26-bookworm-slim
ENV NODE_ENV=production \
    PORT=3000 \
    DATA_DIR=/data \
    WEB_DIR=/app/web
WORKDIR /app
# Text of attached PDFs (poppler) and OCR of images and scans (tesseract, French and English), for search.
RUN apt-get update \
 && apt-get install -y --no-install-recommends poppler-utils tesseract-ocr tesseract-ocr-fra tesseract-ocr-eng \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out /app
RUN mkdir -p /data && chown node:node /data
# Last, because it differs for every image: everything above is then the same layer in a beta and its stable version.
ARG VERSION=dev
LABEL org.opencontainers.image.title="Nibloft" \
      org.opencontainers.image.description="Nibloft, an open-source workspace for notes, docs and databases (based on Nootion by Boris Tronquoy)" \
      org.opencontainers.image.source="https://github.com/tinkerlyn/nibloft" \
      org.opencontainers.image.vendor="Tinkerlyn" \
      org.opencontainers.image.licenses="AGPL-3.0-only" \
      org.opencontainers.image.version="${VERSION}"
ENV NIBLOFT_VERSION=${VERSION}
USER node
VOLUME /data
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/bin/sh", "/app/entrypoint.sh"]
CMD ["node", "dist/index.js"]
