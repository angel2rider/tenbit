# Tenbit — the public site as a server app.
#
# The site is the React app in apps/tenbit-web, built to dist/ and served by
# apps/tenbit-web/server.js: a zero-dependency Node server that answers the
# catalog API from the state JSON files and answers /api/dl/... with a 302 to a
# presigned Hugging Face CDN URL — media never streams through this container.
#
# The catalog state is deliberately NOT baked into the image (state/*.json and
# .env are gitignored, and the state changes on every sync and every admin
# publish). scripts/serve-web.mjs pulls the seven state files from the HF bucket
# before the server starts and refreshes them on a timer, so an admin edit shows
# up here without a redeploy.
#
# Environment (see docs/operations.md → "Publishing on FreeMilk"):
#   HF_TOKEN               read token for the private bucket — API key
#   STREAM_SIGNING_SECRET  optional — keeps /api/dl gated to signed URLs
#   PORT                   injected by the platform (8080)
#   STATE_REFRESH_SECONDS  default 300; 0 pins the catalog to boot

FROM node:22-slim AS build
WORKDIR /app
COPY . .
RUN npm ci --workspace=apps/tenbit-web \
 && npm --workspace=apps/tenbit-web run build

FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    DATA_DIR=/app/data

# Only what the server needs at runtime: the SPA, the server itself and the
# entrypoint. No node_modules — server.js has no runtime dependencies.
COPY --from=build /app/apps/tenbit-web/package.json /app/apps/tenbit-web/package.json
COPY --from=build /app/apps/tenbit-web/server.js /app/apps/tenbit-web/server.js
COPY --from=build /app/apps/tenbit-web/dist /app/apps/tenbit-web/dist
COPY --from=build /app/scripts/serve-web.mjs /app/scripts/serve-web.mjs

RUN mkdir -p /app/data
EXPOSE 8080

CMD ["node", "scripts/serve-web.mjs"]
