# API documentation

Base path: `/api/v1`. JSON in and out. Errors always have this shape:

```json
{ "error": { "code": "validation_error", "message": "Some fields are invalid",
             "details": [{ "path": "name", "message": "Too small" }] } }
```

| Status | Meaning |
|---|---|
| 400 | Invalid input (`validation_error`, `weak_password`, `invalid_limits`, ...) |
| 401 | Not signed in / wrong device credentials |
| 403 | Signed in but not permitted; or missing `X-Requested-With` header (`csrf`) |
| 404 | Not found **or not yours** (other organisations' objects are indistinguishable from missing ones) |
| 409 | Conflict (duplicate e-mail, device ID, threshold; alert already in that state) |
| 413 | Body too large (256 KB; 64 KB for ingestion) |
| 422 | Ingestion: message received, every reading rejected |
| 429 | Rate limited, or account temporarily locked |
| 503 | Database temporarily unavailable |

## Authentication for people

Session cookie `vsid` (HttpOnly, SameSite=Lax, Secure in production), set by `POST /auth/login`.
Every non-GET request must also send the header `X-Requested-With: verdia`.

| Method and path | Permission | Description |
|---|---|---|
| `POST /auth/register` | public (if `ALLOW_SIGNUP`) | Create an organisation and its administrator. Body: `organizationName`, `fullName`, `email`, `password`, `locale?`, `timezone?` |
| `POST /auth/login` | public | Body: `email`, `password` |
| `POST /auth/logout` | – | Revokes the session |
| `GET /auth/me` | signed in | User, organisation, permissions, assigned farms, channel status, VAPID public key |
| `PATCH /auth/me` | signed in | `fullName?`, `locale?`, `phone?`, `telegramChatId?` |
| `POST /auth/password/change` | signed in | `currentPassword`, `newPassword`; signs out other sessions |
| `POST /auth/password/forgot` | public | `email`; always answers 200 |
| `POST /auth/password/reset` | public | `token`, `password`; signs out every session |
| `GET /auth/sessions`, `DELETE /auth/sessions/:id` | signed in | List / revoke own sessions |

Rate limits: 10 requests per minute per client on the sign-in, registration and password
endpoints; 600 per minute overall.

## Roles and permissions

| Permission | Admin | Manager | Operator | Read-only |
|---|:-:|:-:|:-:|:-:|
| `farms.read`, `alerts.read`, `reports.read` | ✓ | ✓ | ✓ | ✓ |
| `alerts.acknowledge`, `alerts.resolve`, `reports.export` | ✓ | ✓ | ✓ | |
| `farms.manage`, `greenhouses.manage`, `devices.manage`, `thresholds.manage`, `notifications.admin` | ✓ | ✓ | | |
| `users.manage`, `org.manage`, `audit.read` | ✓ | | | |

Administrators see every farm of their organisation. Other roles only see the farms assigned to them.

## Farms, greenhouses, crops

| Method and path | Permission | Notes |
|---|---|---|
| `GET /farms?includeArchived=` | farms.read | |
| `POST /farms` | farms.manage | `name`, `location?`, `latitude?`, `longitude?`, `timezone?`, `notes?` |
| `PATCH /farms/:id` | farms.manage | |
| `POST /farms/:id/archive`, `/restore` | farms.manage | |
| `GET /greenhouses?farmId=&includeArchived=` | farms.read | Includes status, latest readings with the limits in force |
| `GET /greenhouses/:id` | farms.read | Greenhouse, its sensor nodes and active alerts |
| `POST /greenhouses` | greenhouses.manage | `farmId`, `name`, `location?`, `lengthM?`, `widthM?`, `heightM?`, `cropId?`, `growthStage?`, `dayStart?`, `dayEnd?`, `notes?` |
| `PATCH /greenhouses/:id` | greenhouses.manage | |
| `POST /greenhouses/:id/archive`, `/restore` | greenhouses.manage | Archiving resolves its open alerts |
| `GET /crops`, `POST /crops` | farms.read / greenhouses.manage | |
| `GET /metric-types` | signed in | Measurement types with units and plausibility bounds |

Greenhouse `status`: `normal`, `warning`, `critical`, `offline`, `no_data`.

## Sensor nodes

| Method and path | Permission | Notes |
|---|---|---|
| `GET /devices?greenhouseId=` | farms.read | |
| `GET /devices/:id` | farms.read | Node, sensors (with calibration), connection history, rejected readings |
| `POST /devices` | devices.manage | `name`, `deviceUid?`, `greenhouseId?`, `model?`, `reportIntervalS?`, `metrics?[]`. **Returns `deviceKey` once.** |
| `PATCH /devices/:id` | devices.manage | `name?`, `greenhouseId?`, `model?`, `reportIntervalS?`, `status?` (active, disabled) |
| `POST /devices/:id/rotate-key` | devices.manage | Returns a new `deviceKey`; the old one stops working immediately |
| `POST /devices/:id/archive` | devices.manage | |
| `PATCH /sensors/:id` | devices.manage | `name?`, `isActive?`, `calibrationOffset?`, `calibrationScale?`, `calibrationNotes?` |

## Sensor ingestion (device credentials)

Headers: `X-Device-Id` and `X-Device-Key` (or `Authorization: Bearer <id>:<key>`). No cookie.
Limit: 240 requests per minute per device.

### `POST /ingest`

```json
{
  "ts": "2026-12-10T22:15:00Z",
  "readings": [
    { "metric": "air_temperature", "value": 23.4 },
    { "metric": "humidity", "value": 61 },
    { "metric": "soil_moisture", "value": 48.5, "ts": 1796940900 }
  ],
  "battery": 87,
  "rssi": -61,
  "firmware": "1.0.0"
}
```

`ts` (message or per reading) accepts ISO 8601, epoch seconds or epoch milliseconds, and defaults
to the server time. Response `202`:

```json
{ "accepted": 3, "duplicates": 0, "late": 0, "rejected": [{ "metric": "ph", "reason": "out_of_range" }] }
```

| Field | Meaning |
|---|---|
| `accepted` | New measurements stored |
| `duplicates` | Same sensor and timestamp already stored; ignored |
| `late` | Stored for history, but older than a newer reading or older than 15 minutes: not shown as current, no alert |
| `rejected[].reason` | `unknown_metric`, `not_a_number`, `out_of_range`, `invalid_timestamp`, `timestamp_in_future`, `timestamp_too_old`, `sensor_disabled` |

Sensors are created automatically the first time a node reports a known measurement type.

### `POST /ingest/heartbeat`

Marks the node as alive. Returns `{ "ok": true, "serverTime": "...", "reportIntervalS": 60 }`.

### MQTT

| Item | Value |
|---|---|
| Port | 8883 (TLS). Plain TCP 18830 exists for development only |
| User name / password | Device ID / device key |
| `gh/<device-id>/telemetry` | Publish the same JSON as `POST /ingest` (max 16 KB) |
| `gh/<device-id>/status` | Publish anything: heartbeat |
| Subscriptions | Only `gh/<device-id>/cmd` is permitted (reserved; the server does not publish commands yet) |

A device publishing to any other topic is refused. Bursts above 30 messages (refill 2 per
second) are dropped.

## Limits (thresholds)

| Method and path | Permission |
|---|---|
| `GET /greenhouses/:id/thresholds` | farms.read |
| `POST /greenhouses/:id/thresholds` | thresholds.manage |
| `PATCH /thresholds/:id`, `DELETE /thresholds/:id` | thresholds.manage |

Body: `metricKey`, `growthStage?` (null = every stage), `profile` (`all`, `day`, `night`),
`warnMin?`, `warnMax?`, `critMin?`, `critMax?`, `delaySeconds`, `hysteresis`, `reminderMinutes`,
`escalateAfterMinutes`, `notifyChannels[]`, `enabled`.

The most specific enabled threshold wins: growth-stage-specific before generic, day or night
before `all`. Day and night are decided from the greenhouse's `dayStart` / `dayEnd` in the farm's
time zone.

`GET /alert-rules` and `PUT /alert-rules/:kind` (thresholds.manage) configure the organisation's
device-health rules: `device_offline`, `low_battery`, `missing_data`, `invalid_data`.

## Alerts

| Method and path | Permission | Notes |
|---|---|---|
| `GET /alerts?status=&severity=&greenhouseId=&from=&to=&limit=&offset=` | alerts.read | `status`: `active` (default), `open`, `acknowledged`, `resolved`, `all` |
| `GET /alerts/:id` | alerts.read | Alert, `events[]` (history), `deliveries[]` (notifications with status and `is_simulated`) |
| `POST /alerts/:id/acknowledge` | alerts.acknowledge | Body `{ "note"?: string }`. Stops reminders and escalation |
| `POST /alerts/:id/resolve` | alerts.resolve | Manual resolution |

Alert `kind`: `threshold_high`, `threshold_low`, `device_offline`, `low_battery`,
`missing_data`, `invalid_data`. `severity`: `warning`, `critical`.

## Notifications

| Method and path | Notes |
|---|---|
| `GET /notifications?limit=` | Own in-app inbox and unread count |
| `POST /notifications/read` | `{ "ids"?: [...] }`; omit `ids` to mark all read |
| `GET /notifications/preferences`, `PUT /notifications/preferences` | Per-channel `enabled` and `minSeverity`; also reports which channels are `live` or `simulated` |
| `POST /notifications/push-subscriptions`, `DELETE ...` | Register / remove a browser push subscription |
| `POST /notifications/test` | `{ "channel": "email" }`; answers `mode: "live" | "simulated"` |
| `GET /notifications/deliveries` | (notifications.admin) organisation-wide delivery log, without message bodies |

## Dashboard, measurements, reports

| Method and path | Permission | Notes |
|---|---|---|
| `GET /dashboard` | farms.read | Totals, greenhouses with latest readings, recent activity, last synchronisation |
| `GET /measurements/series?greenhouseIds=a,b&metric=&from=&to=` | farms.read | Bucketed `avg` / `min` / `max`. Raw data up to 3 days, hourly roll-up beyond |
| `GET /reports/summary?greenhouseIds=&metric=&from=&to=&period=day|week|month` | reports.read | Statistics per sensor (min, avg, max, time outside limits, availability), per-period summaries, alert statistics |
| `GET /reports/export?format=csv|xlsx&...` | reports.export | File download; exports are audit-logged |
| `GET /stream` | farms.read | Server-Sent Events: `measurement`, `alert`, `device`, `notification` |

## Administration

| Method and path | Permission |
|---|---|
| `GET /users`, `POST /users`, `PATCH /users/:id` | users.manage |
| `GET /organization`, `PATCH /organization` | signed in / org.manage |
| `GET /roles` | signed in |
| `GET /settings`, `PUT /settings/:key` | signed in / org.manage |
| `GET /audit-logs?action=&userId=&limit=&offset=` | audit.read |

## Health

| Path | Purpose |
|---|---|
| `GET /healthz` | Liveness: the process is running |
| `GET /readyz` | Readiness: database reachable, worker ticking, MQTT state. 503 when degraded |
