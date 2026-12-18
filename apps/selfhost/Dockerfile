# Kiko's backend and web app on your own server. Build from the repository root:
#   docker build -f apps/selfhost/Dockerfile -t kiko .
#   docker run -d -p 8787:8787 -v kiko-data:/data --name kiko kiko
#   docker logs kiko            # the access key and a sign-in link, printed on first start
#
# To link it to your app.kiko.works account instead of giving it a public address, get a setup code in the
# web app and run once:  docker exec kiko node /app/kiko-selfhost.mjs pair --code <code>  then  docker restart kiko

FROM oven/bun:1 AS build
WORKDIR /src
COPY . .
RUN bun install --frozen-lockfile
ARG KIKO_WEB_BUILD_ID=selfhost
ENV KIKO_WEB_BUILD_ID=${KIKO_WEB_BUILD_ID}
RUN bun run --cwd apps/server build && bun run --cwd apps/web build
# The same layout the setup script installs: the bundled runner, the backend Worker, and its two npm dependencies.
RUN bun apps/selfhost/scripts/pack.ts --layout /out/kiko && cp -R apps/web/dist /out/kiko/web && rm -rf /out/kiko/web/selfhost

# workerd needs glibc, so a Debian image rather than Alpine.
FROM node:24-bookworm-slim
ENV NODE_ENV=production \
    KIKO_HOST=0.0.0.0 \
    KIKO_PORT=8787 \
    KIKO_DATA_DIR=/data
WORKDIR /app
COPY --from=build /out/kiko/package.json package.json
RUN npm install --omit=dev --no-audit --no-fund && npm cache clean --force
COPY --from=build /out/kiko/ ./
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD ["node", "-e", "fetch(`http://127.0.0.1:${process.env.KIKO_PORT}/api/v1/health`).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
ENTRYPOINT ["node", "/app/kiko-selfhost.mjs"]
CMD ["start"]
