# Deployment

**Status: prepared, not deployed.** No public deployment was made and no paid service was
started. The Docker image build could not be verified on the development machine (its Docker
storage was full; see TEST_REPORT.md). Treat the first real build as part of commissioning.

## What runs

| Component | Notes |
|---|---|
| `app` container | API, background worker (alert engine), MQTT broker, static web app. Ports 4100 (HTTP) and 8883 (MQTT TLS) |
| PostgreSQL 16 | Persistent volume required |
| Reverse proxy | Terminates HTTPS for port 4100 (Caddy, nginx, Traefik or the host's managed proxy) |

The server applies pending migrations at start (`AUTO_MIGRATE=false` disables this) and waits up
to about a minute for the database to become reachable.

## Environment variables

Copy `.env.example` to `.env`, or run `node scripts/setup-env.mjs` to generate one with random
secrets. The important ones for production:

| Variable | Production value |
|---|---|
| `NODE_ENV` | `production` |
| `APP_URL` | Public HTTPS URL, e.g. `https://monitor.example.com` |
| `DATABASE_URL` | `postgres://user:password@host:5432/verdia` |
| `POSTGRES_PASSWORD` | Strong and unique |
| `TRUST_PROXY` | `true` behind a reverse proxy |
| `ALLOW_SIGNUP` | `false` unless self-service sign-up is wanted |
| `MQTT_TCP_ENABLED` | `false` |
| `MQTT_TLS_CERT_FILE`, `MQTT_TLS_KEY_FILE` | Paths inside the container, e.g. `/certs/fullchain.pem`, `/certs/privkey.pem` |
| `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY`, `VAPID_SUBJECT` | For web push. Generate once: `npx web-push generate-vapid-keys` |
| `SMTP_*` | Any SMTP provider, for e-mail |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM` | For SMS |
| `TELEGRAM_BOT_TOKEN` | For Telegram |

A channel whose credentials are empty runs in **simulated** mode and says so in the interface.

## Single host with Docker Compose

```bash
node scripts/setup-env.mjs                 # or write .env by hand
# edit .env: NODE_ENV=production, APP_URL, ALLOW_SIGNUP=false, MQTT_TCP_ENABLED=false, providers
docker compose --profile app up -d --build
docker compose logs -f app
curl http://localhost:4100/readyz
```

Create the first organisation: temporarily set `ALLOW_SIGNUP=true`, register through the web
app, then set it back to `false` and restart.

### HTTPS

Put a reverse proxy in front of port 4100. Example with Caddy (automatic certificates):

```
monitor.example.com {
    reverse_proxy app:4100 {
        flush_interval -1        # do not buffer the live event stream
    }
}
```

For nginx, set `proxy_buffering off;` and `proxy_read_timeout 1h;` on `/api/v1/stream`.

### MQTT over TLS

MQTT is not HTTP, so the web proxy does not cover it. Mount a certificate and key for the same
host name into `deploy/certs` (read-only at `/certs`) and set `MQTT_TLS_CERT_FILE` and
`MQTT_TLS_KEY_FILE`. Open port 8883. When the certificate is renewed, restart the container.

For local experiments only, a self-signed certificate can be made with:

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 365 -subj "/CN=localhost" \
  -keyout deploy/certs/privkey.pem -out deploy/certs/fullchain.pem
```

The TLS listener itself was **not exercised** in this delivery; the broker was tested over plain
TCP only.

## Health checks

| Endpoint | Use |
|---|---|
| `/healthz` | Liveness |
| `/readyz` | Readiness: database, worker heartbeat, MQTT. Returns 503 when degraded |

The container has a `HEALTHCHECK` on `/readyz`. Point an **external** uptime monitor at it as
well: if the whole host is down, only something outside it can tell you.

## Backup and restore

The database holds everything. Back it up at least daily and keep copies off the host.

```bash
# Backup (custom format, compressed)
mkdir -p backups
docker exec verdia-postgres pg_dump -U verdia -d verdia -Fc > backups/verdia-$(date +%F).dump

# Restore into an empty database
docker exec verdia-postgres createdb -U verdia verdia_restore
docker exec -i verdia-postgres pg_restore -U verdia -d verdia_restore --no-owner < backups/verdia-2026-12-10.dump
# then point DATABASE_URL at verdia_restore (or rename the databases) and restart the app
```

Schedule the backup with cron or the host's scheduler, and delete old files on a rotation.
Managed PostgreSQL services usually provide automatic backups and point-in-time recovery; prefer
them when the budget allows.

**This procedure is documented but was not rehearsed here.** Rehearse a restore before relying on it.

Also keep, outside the database: the `.env` file (secrets, VAPID keys) and the TLS certificates.

## Upgrades

```bash
git pull
docker compose --profile app up -d --build     # migrations run at start
```

Take a backup first. Migrations are forward-only; there are no down migrations.

## Low-cost hosting options

Prices change often and were **not** checked against the providers' current pages for this
document. Treat the figures as orders of magnitude and verify before choosing.

| Option | Typical cost | Suits this app? | Limitations |
|---|---|---|---|
| Small VPS (Hetzner, OVH, Scaleway, DigitalOcean, ...) with Docker Compose | Roughly 5–10 USD/month for 2 vCPU / 2–4 GB | **Yes, recommended starting point.** Always on, both ports available, full control | You operate it: updates, backups, monitoring, firewall |
| Container platforms (Render, Railway, Fly.io) + managed PostgreSQL | Roughly 10–30 USD/month for an always-on service and a small database | Yes for the web/API part | Check raw TCP support for MQTT on 8883 (not all plans expose it); REST ingestion always works |
| Free tiers of those platforms | 0 | **No for monitoring** | Free services typically sleep when idle or have monthly hour limits, and free databases may expire or pause. A sleeping server runs no alert engine: **alerts would be missed.** Do not use a free tier for real monitoring |
| Serverless functions (Vercel, Netlify, Cloudflare Workers) | Low | **No** | This app needs a long-running process (MQTT broker, background worker, event streams). Could only host the static web app |
| Home server / on-farm mini PC | Hardware + electricity | Possible | Depends on the farm's power and internet; needs a public address or tunnel for remote access |

Whatever the host: continuous monitoring requires an **always-on** process. Any plan that
suspends idle services is unsuitable, regardless of price.

### Capacity

No load test was run. As a starting assumption, the smallest always-on VPS should handle a few
hundred sensor nodes reporting once a minute; measure before committing to larger numbers.

## Operations notes

* **Docker disk space.** PostgreSQL volumes and build caches grow. Monitor free space on the
  host; a full disk makes the container filesystem read-only and stops the database. (This
  happened on the development machine during this project.)
* **Logs** are JSON on standard output; collect them with the host's log driver.
* **Time.** Keep the host clock synchronised (NTP); timestamps are validated against it.
