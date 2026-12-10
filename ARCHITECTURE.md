# Architecture

## Overview

```
 Sensor nodes (ESP32 ...)                      Browsers / installed PWA
   |  MQTT over TLS (8883)   |  HTTPS             |  HTTPS + Server-Sent Events
   v                         v                    v
+--------------------------------------------------------------------------+
|  Verdia server  (one Node.js process, TypeScript)                         |
|                                                                           |
|  Embedded MQTT broker --+                                                 |
|  (Aedes, device auth,   |                                                 |
|   per-device topics)    +--> Ingestion --> Alert engine --> Notifications |
|  REST /api/v1/ingest ---+    validate      thresholds       queue + retry |
|                              dedupe        state machine    providers     |
|  REST /api/v1/* (Fastify): auth, RBAC, farms, limits, reports, exports    |
|  Live stream (SSE)  <---- events published after commit                   |
|  Background worker: offline / missing data / reminders / escalation /     |
|                     notification dispatch / retention                     |
|  Static web app (web/dist)                                                |
+--------------------------------------------------------------------------+
                               |
                               v
                     PostgreSQL 16 (partitioned measurements)
```

One container plus a database is enough to run everything. This was chosen deliberately: the
first customers are small farm businesses, and a single process is cheap to host and easy to
operate. The seams needed to split it later are identified below.

## Technology choices

| Concern | Choice | Why |
|---|---|---|
| API | Node.js 22, TypeScript, Fastify 5 | Preferred stack; Fastify is fast and has first-class plugins for cookies, rate limiting and security headers |
| Database | PostgreSQL 16, `pg` with hand-written parameterised SQL | Preferred; no ORM so that every query's tenant scoping is explicit and reviewable |
| Measurements | Native declarative partitioning by month + hourly roll-up table | Scales IoT volume with plain PostgreSQL; old data is dropped a partition at a time. TimescaleDB would be a drop-in upgrade but adds an extension dependency |
| MQTT | Aedes embedded in the API process | Device credentials live in our database, so the broker authenticates and authorises against them directly; no second service to secure and keep in sync. Alternative considered: Mosquitto with an auth plugin |
| Real time | Server-Sent Events | One-way server-to-browser updates are all the dashboard needs; SSE reconnects by itself and works through ordinary HTTP proxies. WebSocket was not needed |
| Web app | React 19, TypeScript, Vite, React Router | Preferred stack |
| Charts | Hand-written SVG components | Full control over accessibility (table view, legends, limit lines) and ~300 KB smaller than a chart library |
| PWA | Hand-written manifest and service worker | Small and explicit: caches the app shell only, **never** API data, so stale sensor values cannot be mistaken for live ones |
| Passwords | scrypt (Node built-in), N = 2^15 | Memory-hard, no native add-on to compile |
| Sessions | Opaque random token in an HttpOnly, SameSite=Lax cookie; hash stored server-side | Revocable instantly, unlike self-contained JWTs |
| Validation | zod | Every request body, query and parameter is parsed before use |
| i18n | English source strings with French and Arabic dictionaries | Untranslated strings fall back to English; a script verifies coverage |
| Tests | Vitest (API, against real PostgreSQL), Playwright (browser) | |

Versions were verified from the installed packages at build time (Fastify 5.12, pg 8.23, Aedes
2.1, zod 4.6, React 19.3, Vite 8.4, Playwright 1.66). Three API differences from older versions
were found and handled: Aedes 2 is created with `Aedes.createBroker()`, web-push 4 has named
exports only, and nodemailer 10 ships its own types.

## Data flow: one measurement

1. A node publishes to `gh/<device-id>/telemetry` (MQTT) or posts to `/api/v1/ingest` (REST).
   Both paths authenticate the device with its own ID and key.
2. `ingest()` opens **one transaction** per message. For each reading it checks the measurement
   type, the timestamp (not in the future, not too old), that the value is a number, applies the
   sensor's calibration, and checks physical plausibility. Rejections are recorded with a reason.
3. The value is inserted; a duplicate `(sensor, timestamp)` is ignored by the primary key. The
   hourly roll-up is updated in the same transaction.
4. The sensor's "latest value" only moves forward in time. A reading is **current** when it is in
   order and fresher than 15 minutes; otherwise it is stored as `late` for history only.
5. Only current readings reach `evaluateThreshold()`, which picks the limits in force (growth
   stage, day or night), applies hysteresis and the alert delay through a per-sensor state row
   locked `FOR UPDATE`, and opens, updates or resolves an alert. Deduplication is guaranteed by a
   partial unique index: one unresolved alert per condition.
6. After commit, live events are published to connected browsers and notifications are created
   for the entitled users on the channels they enabled.
7. The dispatcher (every 5 s) leases queued notifications with `FOR UPDATE SKIP LOCKED`, sends
   them, records every attempt, and retries failures with back-off (30 s, 2 min, 10 min, 30 min).

Time-driven conditions (node offline, sensor silent, reminders, escalation) are evaluated by the
background worker every 15 seconds under a PostgreSQL advisory lock.

## Multi-tenancy

Every tenant-owned row carries `org_id`. Every query is written with the organisation and, for
non-administrators, the list of assigned farms as parameters. Objects from another organisation
return 404, not 403, so their existence is not revealed. Isolation is verified by a dedicated
test that tries every read and write endpoint across two organisations.

Row-level security in PostgreSQL would add a second line of defence; it was not implemented
(see HANDOVER.md).

## Reliability decisions

| Situation | Behaviour |
|---|---|
| Duplicate message | Ignored (primary key); reported as `duplicates` |
| Out-of-order or buffered message | Stored as `late`; does not replace newer values or raise alerts |
| Server restart | Sessions, alerts and pending alert delays are in the database and survive (tested) |
| Database unavailable at start | The server waits and retries for about a minute |
| Database connection lost while running | Requests answer 503; the pool reconnects; the worker retries next tick. The process no longer crashes (fixed after it was observed, see CHANGELOG) |
| Many nodes reporting at once | No pooled connection is taken inside a transaction; events are deferred until after commit (fixed after a pool deadlock was observed, with a regression test) |
| Notification provider down | Retried with back-off up to 5 attempts, then marked failed |
| Alert storm | One alert per condition; reminders capped at 20; external notifications capped per user and channel per 10 minutes |
| Browser loses connection | The live stream reconnects automatically; the app shows an "offline" banner |
| Node loses connection | Example firmware buffers readings and sends them later with original timestamps |

## Scaling path

The single-process design is sound for hundreds of nodes. To go further:

* **More API instances.** Sessions are in the database and the worker is guarded by an advisory
  lock, so instances can be added. The in-process live-event bus (`server/src/bus.ts`) must then
  be replaced by PostgreSQL `LISTEN/NOTIFY` or Redis; it is the only stateful in-memory piece.
* **Separate broker.** Move MQTT to a dedicated broker (EMQX, Mosquitto) and feed ingestion from
  a shared subscription.
* **Bigger history.** Adopt TimescaleDB (compression, continuous aggregates) or move cold
  partitions to cheaper storage. The partition layout is already compatible.
* **Ingestion throughput.** Each reading currently costs several statements; batching per
  message and caching thresholds in memory are the next optimisations. No load test was run.

## Repository layout

```
server/src/            config, db (migrations, transactions), auth, routes/, services/
  services/ingest.ts   validation, storage, VPD
  services/alerts.ts   threshold state machine, device-health rules, periodic checks
  services/notify.ts   providers, queue, retries, flood control
  services/worker.ts   scheduler, retention
  services/mqtt.ts     embedded broker
  services/reports.ts  dashboard, series, statistics, exports
  migrations/          SQL migrations
  cli/                 migrate, seed, simulate
server/test/           API tests (real PostgreSQL)
web/src/               React app: lib.tsx, ui.tsx, charts.tsx, pages/, locales.ts
web/e2e/               browser tests
firmware/esp32/        example firmware
```
