# The reader: the built web app and the reader server (library, AI jobs) on one port.
# Build from the repository root:  docker build -f apps/server/Dockerfile -t reader .
# One image for both modes: READER_MODE=self (the default) or cloud. See docs/self-hosting/.

FROM node:24-slim AS build
WORKDIR /app
# manifests first, so dependencies are cached until they change
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/ai/package.json packages/ai/
COPY packages/core/package.json packages/core/
COPY packages/shared/package.json packages/shared/
COPY packages/voice/package.json packages/voice/
COPY tools/voice-spike/package.json tools/voice-spike/
RUN npm ci --no-audit --no-fund
COPY tsconfig*.json ./
COPY packages packages
COPY apps apps
RUN npm run build

FROM node:24-slim
ENV NODE_ENV=production \
    READER_HOST=0.0.0.0 \
    READER_PORT=8787 \
    READER_DATA_DIR=/data \
    READER_WEB_DIR=/app/apps/web/dist
WORKDIR /app
COPY --from=build /app/package.json /app/tsconfig.base.json ./
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/packages packages
COPY --from=build /app/apps/server apps/server
COPY --from=build /app/apps/web/dist apps/web/dist
COPY --from=build /app/apps/web/package.json apps/web/
RUN mkdir -p /data && chown node:node /data
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:8787/api/v1/health').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/server/src/index.ts"]
