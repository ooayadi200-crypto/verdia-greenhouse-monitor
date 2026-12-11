# Verdia — smart greenhouse monitoring platform

Verdia lets farm businesses watch their greenhouses from anywhere: sensor nodes send
measurements, growers set their own limits per greenhouse, and the server raises alerts and
notifies the right people when something leaves its range — whether or not anyone has the app open.

It is a real, multi-tenant application: a TypeScript API with a background alert engine and an
embedded MQTT broker, a PostgreSQL database, and an installable React web app in English, French
and Arabic (right-to-left).

> "Verdia" is a working name. Change it with the `APP_NAME` environment variable and the web manifest.

## What is in the box

| Area | Summary |
|---|---|
| Accounts | Organisations, four roles, farm-level access, sessions, password reset, audit log |
| Farms | Farms, greenhouses (location, dimensions, crop, growth stage), archive / restore |
| Sensors | Per-device credentials, MQTT (TLS) and REST ingestion, heartbeat, calibration, connection history |
| Measurements | 14 measurement types incl. calculated VPD; duplicate, invalid and late-data protection |
| Limits | Per greenhouse / measurement / growth stage / day-night; delay, recovery margin, reminders, escalation |
| Alerts | Server-side engine: high, low, critical, prolonged, offline, low battery, missing and invalid data, recovery |
| Notifications | In-app, web push, e-mail, SMS (Twilio), Telegram; retries, delivery tracking, flood control |
| Analysis | Interactive charts, comparison, min/avg/max, time outside limits, availability, CSV / Excel / print |
| Tools | Sensor simulator, demo dataset, ESP32 example firmware |

## Quick start (local)

Requirements: Node.js 20.11+ (22 recommended) and Docker (for PostgreSQL).

```bash
npm install
node scripts/setup-env.mjs      # creates .env with generated secrets (never overwrites)
npm run db:up                   # PostgreSQL 16 in Docker, on 127.0.0.1:55610
npm run migrate
npm run seed                    # demo data; writes .demo-credentials.json and .simulator.json
npm run build                   # builds the web app and the server
npm start                       # http://localhost:4100
```

### Without Docker

If Docker is not available, a self-contained PostgreSQL 17 can be used instead (local use only):

```bash
cd tools/local-db && npm install && cd ../..
node tools/local-db/start.mjs      # leave running; replaces `npm run db:up`
```

It reads the user, password and port from `.env`, so the other commands are unchanged.

In a second terminal, start the simulated sensors:

```bash
npm run simulate                # 11 simulated nodes over MQTT, every 10 s
```

Open **http://localhost:4100** and sign in with an account from `.demo-credentials.json`
(the password is generated when you seed; the file is git-ignored).

For development with hot reload, run `npm run dev:server` and `npm run dev:web`
(the web app is then on http://localhost:5183 and proxies the API).

## Commands

| Command | What it does |
|---|---|
| `npm run db:up` / `db:down` | Start / stop the project's PostgreSQL container |
| `npm run migrate` | Apply pending database migrations |
| `npm run seed` / `npm run seed -- --reset` | Create / recreate the demo organisations |
| `npm run simulate -- [options]` | Sensor simulator (see below) |
| `npm run dev:server`, `npm run dev:web` | Development servers |
| `npm run build`, `npm start` | Production build and start |
| `npm test` | Backend tests (needs the database container) |
| `npm run test:e2e` | Browser tests (needs the app running and Microsoft Edge) |
| `npm run typecheck` | Type-check server and web |
| `node scripts/i18n-keys.mjs --missing` | Check that every string is translated |

### Simulator

```bash
npm run simulate -- --transport mqtt|rest --interval 10 --scenario heat --device <device-id> --duration 600 --chaos
```

Scenarios: `normal`, `heat`, `cold`, `dry`, `humid`, `low_battery`, `faulty` (broken-sensor
values), `offline` (goes silent), `weak_signal`. Without `--scenario` each device uses the
scenario assigned by the seed. `--chaos` also re-sends duplicates and 40-minute-old messages to
exercise the duplicate and out-of-order protections.

## Documentation

| File | Contents |
|---|---|
| [REQUIREMENTS.md](REQUIREMENTS.md) | Requirements baseline and coverage status |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Components, data flow, technical decisions |
| [DATABASE_SCHEMA.md](DATABASE_SCHEMA.md) | Tables, indexes, constraints, retention |
| [API_DOCUMENTATION.md](API_DOCUMENTATION.md) | REST, device ingestion, MQTT, live stream |
| [SECURITY.md](SECURITY.md) | Security model and hardening checklist |
| [TEST_REPORT.md](TEST_REPORT.md) | Tests written, actual results, what was not tested |
| [DEPLOYMENT.md](DEPLOYMENT.md) | Docker, TLS, hosting options, backup and restore |
| [CHANGELOG.md](CHANGELOG.md) | Work log with times, errors and corrections |
| [HANDOVER.md](HANDOVER.md) | Current state, limitations, what needs a human |
| [firmware/esp32/README.md](firmware/esp32/README.md) | ESP32 hardware, wiring and protocol |

## Important notes

* **Demo limits are illustrative.** The thresholds created by the seed are not agronomic
  recommendations. Set limits for your own crop, variety and equipment.
* **Simulated notifications are labelled.** E-mail, SMS and Telegram run in a clearly marked
  simulated mode until provider credentials are configured (see DEPLOYMENT.md).
* **Not yet deployed publicly.** Nothing was deployed and no paid service was started.
