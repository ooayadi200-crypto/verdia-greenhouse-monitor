# Changelog and work log

Times are local machine time. Commit times are exact (from Git); other times are taken from tool
and log output and are approximate. The exact session start time was not recorded.

## 1.0.0 — 2026-12-11 (initial delivery)

### Work log

| Time | Activity | Outcome |
|---|---|---|
| 2026-12-10, start | Inspected the workspace and toolchain | Workspace empty. Node 22, Git, Docker present; no local PostgreSQL or MQTT broker. Ports 3000, 5432, 8080 in use by other projects; disk C: 97 % full, F: nearly full |
| | Decision: isolated folder `greenhouse-monitor`, own ports (4100, 5183, 55610, 18830), own container `verdia-postgres`, npm cache inside the project | No other project touched |
| | Database schema (2 migrations), backend core, ingestion, alert engine, notifications, worker, MQTT broker, routes, simulator, seed | Type check: 3 errors, fixed |
| | First run: migrations applied, demo data seeded, API smoke test | Passed (health, sign-in, dashboard, 401, CSRF) |
| 23:16 | **Commit** `f01d6ca` — backend | |
| 23:20 | First backend test run | 60 of 61 passed; 1 real defect (report duration) |
| 23:26 | **Commit** `9dbc130` — tests and fix | 61 of 61 passed |
| 23:27–00:00 | Web app: design system, charts, 9 screens, French and Arabic | Builds; 493 strings translated |
| ~23:44 | Visual review in the browser (light, dark, phone, Arabic) | 6 issues noted and fixed |
| ~23:50 | First browser test run | 6 of 12 failed: test defect (rate limit) |
| ~23:53 | Second browser run: sign-in hangs | **Connection-pool deadlock found** |
| 23:58 | Fix + regression test; backend suite | 62 of 62 passed |
| 00:04 | Browser suite | 12 of 12 passed |
| 00:05 | **Commit** `09ea91d` — web app, browser tests, deadlock fix, Dockerfile | |
| ~00:08 | Container image build | **Failed: Docker storage read-only.** Database unavailable from this point |
| after 00:08 | Server resilience to database loss; ESP32 example; documentation | Type check and build only (no database to test against) |

### Added

* Multi-tenant API: organisations, users, four roles, farm-level access, sessions, password
  reset, audit log.
* Farms, greenhouses, crops, growth stages, archive and restore.
* Sensor nodes with per-device keys; REST and MQTT ingestion; heartbeat; calibration; connection
  history; automatic sensor provisioning.
* 14 measurement types; calculated vapor pressure deficit.
* Duplicate, invalid, future-dated, too-old and out-of-order handling.
* Thresholds per greenhouse, measurement, growth stage and day/night, with delay, recovery
  margin, reminders and escalation.
* Server-side alert engine: high, low, critical, prolonged, offline, low battery, missing data,
  invalid data, recovery; deduplication; full history.
* Notifications: in-app, web push, e-mail, SMS, Telegram; queue with retries; delivery tracking;
  simulated mode; flood control; per-user preferences.
* Dashboard, comparison, charts, reports with time outside limits and availability; CSV and
  Excel export; print layout.
* Installable web app in English, French and Arabic (right-to-left), light and dark.
* Sensor simulator with nine scenarios and a chaos mode; demo dataset with two organisations.
* ESP32 example firmware and hardware guide.
* Dockerfile, Compose file, environment template, health checks, CI workflow.
* 62 backend tests and 12 browser tests.

### Fixed during development

See the defect table in TEST_REPORT.md (8 entries). The significant ones:

* Connection-pool deadlock under simultaneous ingestion.
* Server crash on lost database connection.
* Orphaned measurements after deleting an organisation.
* Over-counted "time outside limits" in reports.

### Technical decisions

| Decision | Reason | Reversible? |
|---|---|---|
| Embedded MQTT broker (Aedes) instead of Mosquitto | Authenticates devices directly against the database; one service fewer | Yes: ingestion is a function any subscriber can call |
| Server-Sent Events instead of WebSocket | One-way updates; simpler; reconnects by itself | Yes |
| Native PostgreSQL partitioning instead of TimescaleDB | No extension dependency; works on any managed PostgreSQL | Yes: layout is compatible |
| Hand-written SQL, no ORM | Tenant scoping visible in every query | Yes |
| scrypt instead of argon2 | Built into Node; no native module to compile on Windows | Yes: the hash format carries its parameters |
| Hand-written SVG charts instead of a chart library | Accessibility control, smaller bundle | Yes |
| English strings as translation keys | Automatic fallback, less boilerplate | Yes |
| Users assigned per farm, not per greenhouse | Simpler model that matches how farms are staffed | Would need a schema addition |
| Sensors auto-created on first reading | Easier field installation | Could be made opt-in |
| Demo passwords generated at seed time into a git-ignored file | No shared default password in the code | – |
| Working name "Verdia" | A product needs a name; configurable | Yes |

### Known issues at delivery

* The final revision was not re-tested (Docker outage). See TEST_REPORT.md.
* The container image has never been built successfully.
* See HANDOVER.md for the full list of limitations.
