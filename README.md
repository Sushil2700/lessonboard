# Lessonboard

Self-hosted online lessons for tutoring businesses: a shared whiteboard and code editor that keep every lesson's work, video calls, bookings and payments, messaging, invoices and a parent portal. One administrator runs the business settings; tutors teach; students and parents book and join.

## Try it

You need Git and Docker with the Compose plugin. On Linux, install or update them from your package manager or with Docker's script (`curl -fsSL https://get.docker.com | sh`); on Mac or Windows, install Docker Desktop.

```sh
git clone <this repository> lessonboard
cd lessonboard
docker compose up -d
```

The first start builds the images, which takes a few minutes. Then open <http://localhost:8080> and create the administrator account: your name, the email you sign in with, a password, your business name, time zone and currency. Tick **Add a sample tutor, students and parent** to try lessons straight away; those accounts (`tutor@example.test`, `sam@example.test`, `maya@example.test`, `priya@example.test`) share your password.

Everything else is under **Settings** once you are signed in: business details, lesson and booking rules, payments, email, accounts, data retention and the legal documents. Changes apply immediately.

Out of the box nothing leaves the server:

- **Payments are simulated.** Lessons are confirmed without moving money and are labelled as tests. Enter Stripe keys in Settings → Payments and switch to Stripe to take real payments (webhook: `https://<your domain>/api/stripe/webhook`).
- **Email is kept in the log.** Settings → Email chooses SMTP delivery. Until then, invitation and password links appear in full under **Email**, so you can pass them on yourself.
- **Terms and privacy notice are templates.** Edit and publish them in Settings → Legal after a review for your country.

Browsers only allow the camera on `https://` addresses or `localhost`, so to use calls from other devices, run it on a domain as below.

## Run it on a server

Point a domain's DNS at the server, then create a `.env` file next to `compose.yaml`:

```sh
DOMAIN=lessons.example.com
HTTP_PORT=80
HTTPS_PORT=443
```

and run `docker compose up -d` again. Caddy gets a certificate automatically. Open these ports in the firewall: 80 and 443 (TCP), and the video ports 7881/TCP and 7882/UDP. `.env.example` lists every option.

## Updating, backups and data

```sh
git pull && docker compose up -d --build     # update
docker compose logs -f app                   # application log
docker compose down                          # stop; data is kept
```

Data lives in Docker volumes (`postgres-data`, `app-data`, `config`). `docker compose down -v` deletes it permanently.

An encrypted backup of the database and uploaded files is written every night at 03:00 (in the business time zone) to `./backups`; copy that folder somewhere else. Backups are encrypted with `BACKUP_ENCRYPTION_KEY`, generated on the first start: keep a copy of it apart from the backups, because they cannot be restored without it.

```sh
docker compose exec app cat /config/secrets.env                    # shows the key; store it safely
docker compose exec app node_modules/.bin/tsx scripts/backup.ts    # back up now
```

To restore, start an empty installation with the same `secrets.env`, then run `RESTORE_DATABASE_URL=<empty database URL> node_modules/.bin/tsx scripts/restore.ts <file>` in the `app` container before anyone signs in.

## Using the whiteboard

Each tutor and student pair has saved whiteboard and code tabs. Tutors and students can open them at any time, not only during a lesson; parents can view them. The camera and microphone check opens when a lesson starts: choose **Join lesson**, or **Draw without call** on a second device such as a tablet.

In the top bar, the lock button locks the student's view to the tutor's screen, the calculator is shared by both, and the full-screen button fills the browser tab. Cameras sit in a resizable pane on the right or float over the board.

Shortcuts: **D** pen, **H** highlighter, **E** eraser, **S** select, **T** text, **R** shapes, **V** hand. Hold Space, middle-drag or right-drag to pan. Ctrl/Cmd+A selects, Ctrl/Cmd+D duplicates. Paste text or images straight onto the board.

## How it is built

- `apps/web`: React interface, Konva whiteboard, CodeMirror editor, LiveKit video client.
- `apps/api`: Fastify API on PostgreSQL (Drizzle): accounts, bookings, payments, settings.
- `apps/sync`: Hocuspocus/Yjs collaboration server; saves every board to PostgreSQL.
- `apps/worker`: scheduled jobs for email, reminders, refunds, recurring lessons, retention and backups.
- `packages/shared`: contracts, booking policy and the settings schema (`settings.ts` lists every setting).
- `server.ts`: runs the API, sync server and jobs in one process.
- `compose.yaml`: `init` creates secrets and the video configuration once; then `postgres`, `app`, `livekit` (video) and `web` (Caddy, which serves the interface and routes `/api`, `/sync` and `/livekit`).

Known limitations: sign-in throttling counts by IP address. Calls need the video ports reachable directly; there is no TURN relay over port 443 for very restrictive networks. Currencies must use two decimal places. Settings, including the Stripe and SMTP secrets, are stored in the database, so protect its backups.

## Development

Requires Node 22.13 or newer, pnpm 10 and PostgreSQL 18 (with the `btree_gist` extension, included in standard builds).

```sh
pnpm install
pnpm secrets      # generates .local/config/secrets.env and livekit.yaml once
cat > .env <<'EOF'
SECRETS_FILE=.local/config/secrets.env
DATABASE_URL=postgresql://localhost/lessonboard
APP_URL=http://localhost:5173
EOF
pnpm dev          # API, sync and jobs
pnpm dev:web      # interface on http://localhost:5173
```

Video in development needs LiveKit on port 7880, for example `docker run --rm -p 7880:7880 -p 7881:7881 -p 7882:7882/udp -v $PWD/.local/config:/config livekit/livekit-server:v1.13.9 --config /config/livekit.yaml`.

Checks: `pnpm check` runs lint, types, server tests (they create and drop their own databases, so the database user needs `CREATEDB`), client tests and the build; `pnpm test:lesson-tools` checks the whiteboard engine. Browser tests (`pnpm test:e2e`) run against a running installation with demo accounts from `pnpm seed:demo`; set `TEST_BASE_URL` and, for a Docker installation, copy `/app/.local/demo-accounts.json` out of the `app` container into `.local/`.
