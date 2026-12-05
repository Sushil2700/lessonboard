# Lessonboard
This is a local fork of a system I had built for my own business, then used Claude code to port as a Platform that can be used by any business
## Purpose
A step to independence from services like LessonSpace (This project has no coorelation to any services and is a clean start, from only inspirations of the services).

Self-hosted online lessons for tutoring businesses: a shared whiteboard and code editor that keep every lesson's work, video calls, bookings and payments, invoices, messaging and a parent portal. One administrator manages the business; tutors teach; students and parents book and join.
## Testing
Tested with real lessons, hosted on ubuntu 26, whiteboard tested on Linux, Windows, Android, IOS, Mac, browsers tested: Firefox, Chrome(ium based), Safari, Duckduckgo

## Initial setup

Requirements: Git and Docker with the Compose plugin. On Linux, install or update Docker from your package manager or with `curl -fsSL https://get.docker.com | sh`; on Mac or Windows, install Docker Desktop.

```sh
git clone https://github.com/Sushil2700/lessonboard.git
cd lessonboard
docker compose up -d
```

> [!NOTE] Failures
> You may need to use sudo for docker compose, and voice/video will NOT work without domain see [docs](docs/hosting.md)

The first start builds the images (a few minutes). Open <http://localhost:8848> and create the administrator account: name, sign-in email, password, business name, time zone and currency. Tick **Add a sample tutor, students and parent** to try a lesson straight away; those accounts share your password.

No configuration is needed for this: secrets are generated on first start, payments are simulated and email stays in the admin's email log.

## Full setup
(Claude code/codex, can do this quick and easily)

### 1. Environment (`.env`)

Optional. Create `.env` next to `compose.yaml` (start from `.env.example`), then run `docker compose up -d` again.

| Variable | Default | Purpose |
|---|---|---|
| `DOMAIN` | empty | Public domain name. Turns on automatic HTTPS (Let's Encrypt). |
| `HTTP_PORT` | `8848` | Port for the app. Set `80` when `DOMAIN` is set. |
| `HTTPS_PORT` | `8443` | HTTPS port. Set `443` when `DOMAIN` is set. |
| `RTC_TCP_PORT` | `7881` | Video media over TCP. |
| `RTC_UDP_PORT` | `7882` | Video media over UDP. |
| `PUBLIC_IP` | empty | Address browsers use for video, if automatic detection picks the wrong one. |

A server with a domain:

```sh
DOMAIN=lessons.example.com
HTTP_PORT=80
HTTPS_PORT=443
```

Point the domain's DNS at the server and open ports 80/TCP, 443/TCP, 7881/TCP and 7882/UDP. Hosting without a domain is covered in [docs/hosting.md](docs/hosting.md).

### 2. API keys and providers

Entered by the administrator in the app under **Settings**, not in `.env`.

| Provider | Where | What to enter |
|---|---|---|
| Stripe (payments) | Settings → Payments | Secret key (`sk_live_…` or `sk_test_…`) and webhook signing secret. Create the webhook at `https://<your domain>/api/stripe/webhook`, then set **Payments** to Stripe. |
| SMTP (email) | Settings → Email | Host, port, TLS, user, password and from address, then set **Delivery** to SMTP. **Email → Email sending and DNS checks** checks your DNS records and sends a test email. |

Also review Settings → Business (name, address, tax) and Settings → Legal (the terms and privacy notice are templates).

### 3. Generated secrets

Created once in the `config` volume. Keep a copy of `BACKUP_ENCRYPTION_KEY` away from the backups; they cannot be restored without it.

```sh
docker compose exec app cat /config/secrets.env
```

### Documentation

- [Hosting](docs/hosting.md): domains, ports, running without a domain
- [Configuration](docs/configuration.md): every Settings group, payments, email, legal
- [Operations](docs/operations.md): updates, logs, data, backups and restore
- [Using Lessonboard](docs/using.md): roles, lessons and the whiteboard
- [Architecture](docs/architecture.md): components and known limitations
- [Development](docs/development.md): local setup and tests
