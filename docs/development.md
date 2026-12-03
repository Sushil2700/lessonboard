# Development

Requires Node 22.13 or newer, pnpm 10 and PostgreSQL 18 (with `btree_gist`, included in standard builds).

```sh
pnpm install
pnpm secrets      # generates .local/config/secrets.env and livekit.yaml once
cat > .env <<'ENV'
SECRETS_FILE=.local/config/secrets.env
DATABASE_URL=postgresql://localhost/lessonboard
APP_URL=http://localhost:5173
ENV
pnpm dev          # API, sync and jobs
pnpm dev:web      # interface on http://localhost:5173
```

For video, run LiveKit on port 7880:

```sh
docker run --rm -p 7880:7880 -p 7881:7881 -p 7882:7882/udp -v $PWD/.local/config:/config livekit/livekit-server:v1.13.9 --config /config/livekit.yaml
```

## Checks

| Command | Runs |
|---|---|
| `pnpm check` | Lint, types, server tests, client tests and the build |
| `pnpm test` | Server tests. They create and drop their own databases, so the database user needs `CREATEDB`. |
| `pnpm test:lesson-tools` | Whiteboard engine, sync and calculator checks |
| `pnpm test:e2e` | Browser tests against a running installation |

Browser tests need demo accounts from `pnpm seed:demo` and `TEST_BASE_URL`. For a Docker installation, run the seed inside the `app` container and copy `/app/.local/demo-accounts.json` into `.local/`.

## Database changes

Edit `apps/api/src/schema.ts`, then run `pnpm db:generate` to add a migration. Migrations run automatically when the app starts.
