# Database schema

PostgreSQL 16. Migrations are plain SQL in `server/src/migrations`, applied in filename order by
`npm run migrate` (and automatically at server start unless `AUTO_MIGRATE=false`). Each runs in
its own transaction under an advisory lock; applied versions are recorded in `schema_migrations`.

| Migration | Contents |
|---|---|
| `001_init.sql` | All tables, indexes, constraints, partitioning |
| `002_reference_data.sql` | Roles, permissions, measurement types, crop catalogue, platform settings |
| `003_measurements_fk.sql` | Measurements are deleted with their sensor |

Conventions: UUID primary keys, `timestamptz` everywhere, `text` + `CHECK` instead of enum types,
`org_id` on every tenant-owned table.

## Entities

### Tenancy and access

| Table | Purpose | Key columns |
|---|---|---|
| `organizations` | A farm business (tenant) | `name`, `slug` (unique), `timezone`, `archived_at` |
| `roles` | admin, manager, operator, viewer | `key`, `rank` |
| `permissions` | 14 named permissions | `key`, `description` |
| `role_permissions` | Which role has which permission | (`role_key`, `permission_key`) |
| `users` | People | `org_id`, `email` (citext, unique), `password_hash`, `role_key`, `locale`, `phone`, `telegram_chat_id`, `is_active`, `failed_login_count`, `locked_until` |
| `user_farm_access` | Farms a non-admin may see | (`user_id`, `farm_id`) |
| `sessions` | Server-side sessions | `token_hash` (unique), `expires_at`, `revoked_at`, `ip`, `user_agent` |
| `password_reset_tokens` | Single-use reset tokens | `token_hash`, `expires_at`, `used_at` |

### Farms

| Table | Purpose | Key columns |
|---|---|---|
| `farms` | A site | `name`, `location`, `latitude`, `longitude`, `timezone`, `archived_at` |
| `greenhouses` | A growing structure | `farm_id`, `name`, `length_m`, `width_m`, `height_m`, `crop_id`, `growth_stage`, `day_start`, `day_end`, `archived_at` |
| `crops` | Crop catalogue | `org_id` (NULL = built-in), `name`, `growth_stages[]` |

### Devices and data

| Table | Purpose | Key columns |
|---|---|---|
| `metric_types` | Extensible list of measurement types | `key`, `unit`, `valid_min`, `valid_max`, `decimals`, `is_derived`, `is_diagnostic` |
| `devices` | Sensor nodes | `device_uid` (unique), `secret_hash`, `secret_hint`, `greenhouse_id`, `status`, `report_interval_s`, `is_online`, `last_seen_at`, `last_battery_pct`, `last_rssi_dbm` |
| `device_connection_events` | Connection history | `event` (online, offline, auth_failed, key_rotated), `transport`, `occurred_at` |
| `sensors` | One measurement channel of a node (or a calculated one) | `device_id`, `greenhouse_id`, `metric_key`, `is_derived`, `calibration_offset`, `calibration_scale`, `calibrated_at`, `last_value`, `last_recorded_at`, `last_quality` |
| `measurements` | Raw readings, **partitioned by month** | PK (`sensor_id`, `recorded_at`), `greenhouse_id` (at measurement time), `value`, `raw_value`, `quality` (good, late), `source` (rest, mqtt, derived, import), `received_at` |
| `measurement_hourly` | Hourly roll-up maintained at ingestion | PK (`sensor_id`, `bucket`), `n`, `sum_value`, `min_value`, `max_value` |
| `rejected_measurements` | Why a reading was refused | `device_id`, `metric_key`, `raw_value`, `reason` |

### Limits and alerts

| Table | Purpose | Key columns |
|---|---|---|
| `thresholds` | Environmental limits | `greenhouse_id`, `metric_key`, `growth_stage`, `profile` (all, day, night), `warn_min`, `warn_max`, `crit_min`, `crit_max`, `delay_seconds`, `hysteresis`, `reminder_minutes`, `escalate_after_minutes`, `notify_channels[]`, `enabled` |
| `alert_rules` | Per-organisation device-health rules | `kind` (device_offline, low_battery, missing_data, invalid_data), `enabled`, `severity`, `params` (jsonb) |
| `sensor_alert_state` | Evaluation state per sensor (survives restarts) | `level`, `pending_level`, `pending_since` |
| `alerts` | Alert instances | `kind`, `severity`, `status` (open, acknowledged, resolved), `dedupe_key`, `trigger_value`, `peak_value`, `last_value`, `limit_value`, `opened_at`, `acknowledged_at/by`, `resolved_at/by`, `resolution` (auto, manual), `reminder_count`, `escalated_at` |
| `alert_events` | Full history of each alert | `type` (opened, severity_changed, reminder, escalated, acknowledged, resolved, recovered), `user_id`, `data` |

### Notifications

| Table | Purpose | Key columns |
|---|---|---|
| `notifications` | One message to one user on one channel | `channel`, `kind`, `title`, `body`, `status` (pending, sent, simulated, failed, suppressed), `is_simulated`, `attempts`, `next_attempt_at`, `last_error`, `read_at` |
| `notification_attempts` | Every delivery attempt | `attempt_no`, `provider`, `status`, `error`, `provider_ref`, `duration_ms` |
| `notification_preferences` | Per-user channel settings | (`user_id`, `channel`), `enabled`, `min_severity` |
| `push_subscriptions` | Browser push endpoints | `endpoint` (unique), `p256dh`, `auth` |

### Audit and settings

| Table | Purpose |
|---|---|
| `audit_logs` | Who did what, when, from where (`action`, `entity_type`, `entity_id`, `ip`, `details`) |
| `system_settings` | Key / value settings; `org_id` NULL = platform default |

## Relationships

```
organizations 1─* users ─* user_farm_access *─ farms
organizations 1─* farms 1─* greenhouses 1─* devices 1─* sensors 1─* measurements
                               │                          └─1 sensor_alert_state
                               ├─* thresholds
                               └─* alerts 1─* alert_events
                                     └─* notifications 1─* notification_attempts
```

Deleting an organisation cascades to everything it owns, including raw measurements.
Farms, greenhouses and devices are normally **archived**, not deleted, to keep history.

## Important constraints

| Constraint | Effect |
|---|---|
| `measurements` PK (`sensor_id`, `recorded_at`) | Duplicate readings are impossible |
| `alerts_active_dedupe_uq` — unique `dedupe_key` where `status <> 'resolved'` | At most one unresolved alert per condition, even under concurrency |
| `thresholds_uq` — (`greenhouse_id`, `metric_key`, `growth_stage`, `profile`) | No conflicting limits |
| `thresholds` CHECKs | min < max, critical limits outside the acceptable range, at least one limit |
| `sensors_device_metric_uq`, `sensors_derived_uq` | One sensor per node and type; one calculated sensor per greenhouse and type |
| `devices.device_uid` CHECK and UNIQUE | Valid, globally unique device IDs |
| `users.email` unique (case-insensitive) | One account per address |

## Indexes for the main access paths

| Query | Index |
|---|---|
| Series for a sensor and period | `measurements` PK (`sensor_id`, `recorded_at`), per partition |
| Greenhouse history | `measurements_greenhouse_time_idx` (`greenhouse_id`, `recorded_at DESC`) |
| Long-range charts and reports | `measurement_hourly` PK, `measurement_hourly_gh_idx` |
| Active alerts for an organisation | `alerts_org_status_idx` (`org_id`, `status`, `opened_at DESC`) |
| Alerts for a greenhouse | `alerts_greenhouse_idx` |
| Notification queue | `notifications_pending_idx` (partial, `status = 'pending'`) |
| A user's inbox | `notifications_user_idx` |
| Audit log | `audit_logs_org_idx` |
| Session lookup | `sessions.token_hash` unique |

## Measurement storage and retention

* `measurements` is range-partitioned by month on `recorded_at`. `ensure_measurement_partitions()`
  creates partitions ahead of time (the worker calls it hourly); a default partition catches
  anything outside the prepared range.
* The retention job drops whole monthly partitions older than the raw-data retention period.
  This is fast and leaves no bloat.
* `measurement_hourly` is kept after raw data is dropped, so long-term trends remain available.

| Setting (`system_settings`, platform level) | Default |
|---|---|
| `retention.raw_measurement_days` | 400 |
| `retention.rejected_days` | 30 |
| `retention.notification_days` | 180 |
| `retention.audit_days` | 730 |
| `ingest.max_future_seconds` | 300 |
| `ingest.max_age_days` | 30 |
| `ingest.late_after_seconds` | 900 |
| `notifications.max_per_user_per_10min` | 12 |

Rough sizing: one sensor reporting every 60 s produces about 525,000 rows per year
(roughly 40–50 MB with indexes). 500 sensors is about 260 million rows per year, which
partitioned PostgreSQL handles; beyond that, see the scaling notes in ARCHITECTURE.md.
These are estimates, not measurements.

## Access restrictions

The application connects with one database role. For production, use a role that owns the schema
for migrations and a separate least-privilege role for the running server:

```sql
CREATE ROLE verdia_app LOGIN PASSWORD '...';
GRANT CONNECT ON DATABASE verdia TO verdia_app;
GRANT USAGE ON SCHEMA public TO verdia_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO verdia_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO verdia_app;
GRANT EXECUTE ON FUNCTION ensure_measurement_partitions(int, int) TO verdia_app;
```

Note that the retention job creates and drops partitions, which needs ownership of
`measurements`. Either run the worker with the owner role or schedule
`ensure_measurement_partitions` and partition drops separately. This split was **not** set up or
tested in this delivery.
