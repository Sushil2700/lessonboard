# Architecture

| Path | Role |
|---|---|
| `apps/web` | React interface, Konva whiteboard, CodeMirror editor, LiveKit video client |
| `apps/api` | Fastify API on PostgreSQL (Drizzle): accounts, bookings, payments, settings, setup |
| `apps/sync` | Hocuspocus/Yjs collaboration server; saves every board to PostgreSQL |
| `apps/worker` | Scheduled jobs (pg-boss): email, reminders, refunds, recurring lessons, retention, backups |
| `packages/shared` | Contracts, booking policy and the settings schema |
| `server.ts` | Runs the API, sync server and jobs in one process |
| `scripts/init.ts` | Generates secrets and the LiveKit configuration on first start |
| `Caddyfile` | Serves the interface; routes `/api`, `/sync` and `/livekit` |
| `content/legal` | Templates published on first start |

## Settings

`packages/shared/src/settings.ts` defines two kinds of setting:

- **Infrastructure**, read from the environment: database, secrets, ports and paths.
- **Business settings**: the fields shown in the admin Settings page.

At start the app combines the defaults, the environment and the values saved in the `app_settings` table. Later saves are applied to the same in-memory object, so every module sees them immediately.

## Request flow

The browser talks only to Caddy:

- `/api/*` goes to the API on port 3001.
- `/sync` goes to the collaboration server on port 3002.
- `/livekit/*` goes to LiveKit on port 7880.
- Everything else is the built interface.

Video media goes directly between browsers and LiveKit on the RTC ports.

## Known limitations

- No TURN relay over 443; restrictive networks cannot carry calls.
- Sign-in throttling counts per IP address.
- Amounts are stored in hundredths, so only two-decimal currencies are allowed.
- Stripe and SMTP secrets are stored in the database; protect its backups.
- Carried over from the original platform and not yet addressed:
  - malformed whiteboard data written by a client can be saved and break other clients;
  - uploads, sync and exports have limited resource budgets;
  - disabling an account does not remove it from a call that is already running.
