# Requirements baseline and coverage

Source: the project brief of 2026-12-10. Status legend: **Done** = implemented and verified by an
automated test or by direct observation; **Partial** = implemented with a stated limitation;
**Config** = implemented, needs credentials/infrastructure to operate for real; **Not done**.

## A. Authentication and security

| Requirement | Status | Notes |
|---|---|---|
| Secure login | Done | scrypt hashes, generic errors, lockout after 8 failures, rate limit 10/min |
| Account management | Done | Profile, language, phone, Telegram ID |
| Password reset | Done | Single-use 60-minute token, only its hash is stored; e-mail delivery is Config |
| Role-based access control | Done | Table-driven roles and permissions, enforced on the server |
| Organisation-level isolation | Done | Every query scoped by organisation; 404 for foreign objects |
| Admin, farm manager, operator, read-only | Done | Plus farm-level assignment for non-admins |
| Session management | Done | Server-side sessions, list / revoke, revoked on password change |
| Security audit logs | Done | Sign-ins, failures, lockouts, every management action |

## B. Main dashboard

All ten items Done: farms, greenhouses, normal / abnormal counts, critical alerts, connected and
disconnected sensors, latest measurements, 24-hour trends, recent activity, last synchronisation
time. Status always combines colour, icon and text.

## C. Farm and greenhouse management

| Requirement | Status | Notes |
|---|---|---|
| Create, edit, archive farms and greenhouses | Done | Archive is reversible |
| Location, dimensions, crop type | Done | Plus growth stage and day/night hours |
| Assign users | Partial | Users are assigned per **farm**, not per individual greenhouse |
| Assign sensors | Done | Sensor nodes are assigned to a greenhouse and can be moved |
| Individual environmental requirements | Done | Limits per greenhouse |
| Compare conditions | Done | Side-by-side table and multi-greenhouse charts |
| Operational status of every greenhouse | Done | Within limits / warning / critical / offline / no data |

## D. Environmental monitoring

All 14 listed measurement types are supported (`metric_types` table, extensible by inserting a
row). VPD is calculated only when fresh temperature **and** humidity exist. Units, timestamps,
sensor identity and data quality (`good` / `late`) are shown. A greenhouse only shows the sensors
it actually has.

## E. Sensor and IoT management

| Requirement | Status | Notes |
|---|---|---|
| Unique device identification, registration | Done | Globally unique device ID |
| Device-specific credentials | Done | Key shown once, stored hashed, rotatable |
| MQTT ingestion | Done | Embedded broker, per-device topic ACL; TLS listener is Config (needs a certificate) |
| REST ingestion | Done | |
| Configurable measurement frequency | Done | Per node; drives offline / missing-data detection |
| Heartbeat, battery, offline detection | Done | |
| Duplicate prevention | Done | Primary key (sensor, timestamp) |
| Invalid measurement rejection | Done | Physical plausibility bounds; rejections are recorded |
| Timestamp validation | Done | Future / too old / unreadable are rejected |
| Calibration metadata | Done | Offset, factor, date, note |
| Connection history | Done | |
| Delayed data must not replace newer readings or raise misleading alerts | Done | Tested |
| Configurable simulator | Done | 9 scenarios, MQTT or REST, chaos mode |
| ESP32 integration example | Partial | Written and documented; **not run on physical hardware** |

## F. Thresholds

All items Done: minimum, maximum, warning and critical levels, day and night profiles, growth
stage, alert delay, recovery margin (hysteresis), notification channels, reminders, escalation,
enabled / disabled. Demo values are explicitly labelled as non-agronomic.

## G. Alert engine

All detection types Done and tested: high, low, critical, prolonged (delay), sensor
disconnection, low battery, missing measurements, invalid data, return to normal. Also Done:
automatic creation, severity, deduplication, reminders, escalation, acknowledgment, resolution,
recovery, full history, notification retries, delivery status, flood prevention. The engine runs
inside the server process, independently of any browser.

## H. Notifications

| Channel | Status | Notes |
|---|---|---|
| In-app | Done | Real, live |
| Web push | Config | Real implementation (VAPID keys are generated locally). Needs HTTPS or localhost, a production build and a browser permission grant. **Not verified end to end with a real browser subscription.** |
| E-mail | Config | Real SMTP implementation; simulated until `SMTP_HOST` is set. Not tested against a real mail server. |
| SMS | Config | Real Twilio implementation; simulated until credentials are set. Not tested against Twilio. |
| Telegram | Config | Real Bot API implementation; simulated until a bot token is set. Not tested against Telegram. |

Simulated deliveries are stored with `is_simulated = true` and shown as "Simulated, not really sent".

## I. Analysis and reports

All items Done: interactive charts, date range, comparison, min / max / average, time outside
limits, alert frequency, sensor availability, daily / weekly / monthly summaries, CSV and Excel
export, printable report (print stylesheet).

## J. Administration

Users, organisation, farms, greenhouses, sensors, permissions (read-only matrix), notification
settings, system settings, audit log: Done. Backup and restore: documented procedure
(DEPLOYMENT.md); **the restore procedure was not rehearsed**.

| Limitation | Detail |
|---|---|
| Roles are fixed | The role / permission matrix is stored in tables but there is no screen to edit it |
| No platform super-admin | Each organisation administers itself; there is no cross-tenant operator console |
| Retention values | Platform-wide, changed in the database, not from the UI |

## Design

Mobile-first responsive layout, light and dark modes, English / French / Arabic with right-to-left
layout: Done and browser-tested. Accessibility basics are in place (labels, focus, contrast-aware
palette, status never by colour alone); **no formal WCAG audit and no screen-reader testing** were done.

## Deployment

Dockerfile, Compose file, environment template, migrations, health checks, backup instructions,
hosting options: written. **The container image build was not verified** (see TEST_REPORT.md).
No public deployment was made.
