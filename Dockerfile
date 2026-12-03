FROM node:22.23.1-alpine AS build
WORKDIR /app
RUN npm install --global pnpm@10.34.6
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY apps/sync/package.json apps/sync/package.json
COPY apps/worker/package.json apps/worker/package.json
COPY packages/shared/package.json packages/shared/package.json
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# API, whiteboard sync and background jobs in one process.
FROM build AS app
RUN apk add --no-cache font-dejavu postgresql18-client
ENV NODE_ENV=production
EXPOSE 3001 3002
CMD ["node_modules/.bin/tsx", "server.ts"]

# Serves the web app and routes everything else to the app and video servers.
FROM caddy:2.11.7-alpine AS web
COPY --from=build /app/apps/web/dist /srv
COPY Caddyfile /etc/caddy/Caddyfile
