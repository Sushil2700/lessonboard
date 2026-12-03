# Hosting

Lessonboard runs as five containers from `compose.yaml`:

- `init` creates the secrets and the video configuration, then exits.
- `postgres` is the database.
- `app` runs the API, whiteboard sync and background jobs.
- `livekit` is the video server.
- `web` is Caddy: it serves the interface and routes `/api`, `/sync` and `/livekit`.

## Ports

| Port | Protocol | Used for | Variable |
|---|---|---|---|
| 8848 | TCP | The app (HTTP) | `HTTP_PORT` |
| 8443 | TCP and UDP | HTTPS, only with a domain | `HTTPS_PORT` |
| 7881 | TCP | Video media fallback | `RTC_TCP_PORT` |
| 7882 | UDP | Video media | `RTC_UDP_PORT` |

The video ports are used directly by browsers, so they must be reachable from wherever people join. The number published on the host is the same as the number inside the container, so change them only through the variables.

## With a domain

```sh
DOMAIN=lessons.example.com
HTTP_PORT=80
HTTPS_PORT=443
```

Point the domain's DNS (A or AAAA record) at the server and open 80, 443, 7881/TCP and 7882/UDP. Caddy obtains and renews the certificate. The video server discovers its public address automatically; set `PUBLIC_IP` if it picks the wrong one.

## Without a domain

Browsers allow the camera and microphone only on `https://` pages or on `localhost`, which decides what works:

| Setup | Whiteboard, bookings, messages | Video calls |
|---|---|---|
| `http://localhost:8848` on the same computer | Yes | Yes |
| A free hostname for your IP, such as sslip.io or DuckDNS | Yes | Yes |
| `http://<LAN IP>:8848` from other devices | Yes | No (not HTTPS) |
| A web tunnel (Cloudflare Tunnel and similar) | Yes | Usually not: video ports are not tunnelled |

A free hostname works like a domain. sslip.io needs no sign-up: `203-0-113-5.sslip.io` resolves to `203.0.113.5`.

```sh
DOMAIN=203-0-113-5.sslip.io
HTTP_PORT=80
HTTPS_PORT=443
```

Ports 80 and 443 must reach the server (forward them on a home router).

Links in emails use `https://<DOMAIN>`, or `http://localhost:<HTTP_PORT>` when no domain is set, so without a domain the links only work on the server itself.

## Known limitations

- There is no TURN relay over port 443, so networks that block the video ports cannot join calls.
- Sign-in throttling counts attempts per IP address.
