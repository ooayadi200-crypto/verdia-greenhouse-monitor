-- 001_init.sql : core schema for the Verdia greenhouse monitoring platform.
-- Conventions: uuid primary keys, timestamptz everywhere, text + CHECK instead of enum types
-- (easier to evolve), every tenant-owned table carries org_id for isolation.

CREATE EXTENSION IF NOT EXISTS citext;

-- ───────────────────────── Tenancy, users, access control ─────────────────────────
CREATE TABLE organizations (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name        text NOT NULL CHECK (length(name) BETWEEN 2 AND 120),
  slug        text NOT NULL UNIQUE,
  timezone    text NOT NULL DEFAULT 'UTC',
  created_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz
);

CREATE TABLE roles (
  key   text PRIMARY KEY,
  name  text NOT NULL,
  rank  int  NOT NULL            -- higher = more privileged
);

CREATE TABLE permissions (
  key         text PRIMARY KEY,
  description text NOT NULL
);

CREATE TABLE role_permissions (
  role_key       text NOT NULL REFERENCES roles(key) ON DELETE CASCADE,
  permission_key text NOT NULL REFERENCES permissions(key) ON DELETE CASCADE,
  PRIMARY KEY (role_key, permission_key)
);

CREATE TABLE users (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  email              citext NOT NULL UNIQUE,
  full_name          text NOT NULL CHECK (length(full_name) BETWEEN 1 AND 120),
  password_hash      text NOT NULL,
  role_key           text NOT NULL REFERENCES roles(key),
  locale             text NOT NULL DEFAULT 'en' CHECK (locale IN ('en','fr','ar')),
  phone              text,
  telegram_chat_id   text,
  is_active          boolean NOT NULL DEFAULT true,
  failed_login_count int NOT NULL DEFAULT 0,
  locked_until       timestamptz,
  last_login_at      timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now(),
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX users_org_idx ON users(org_id);

CREATE TABLE sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash   text NOT NULL UNIQUE,          -- sha256 of the opaque cookie token
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  revoked_at   timestamptz,
  ip           text,
  user_agent   text
);
CREATE INDEX sessions_user_idx ON sessions(user_id) WHERE revoked_at IS NULL;

CREATE TABLE password_reset_tokens (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- ───────────────────────── Farms, greenhouses, crops ─────────────────────────
CREATE TABLE crops (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id        uuid REFERENCES organizations(id) ON DELETE CASCADE,  -- NULL = built-in catalogue entry
  name          text NOT NULL,
  growth_stages text[] NOT NULL DEFAULT ARRAY['seedling','vegetative','flowering','fruiting'],
  notes         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX crops_name_uq ON crops (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name));

CREATE TABLE farms (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name        text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  location    text,
  latitude    double precision CHECK (latitude BETWEEN -90 AND 90),
  longitude   double precision CHECK (longitude BETWEEN -180 AND 180),
  timezone    text NOT NULL DEFAULT 'UTC',
  notes       text,
  archived_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX farms_org_idx ON farms(org_id);

-- Non-admin users only see the farms they are assigned to.
CREATE TABLE user_farm_access (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  farm_id uuid NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
  PRIMARY KEY (user_id, farm_id)
);

CREATE TABLE greenhouses (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id       uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  farm_id      uuid NOT NULL REFERENCES farms(id) ON DELETE CASCADE,
  name         text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
  location     text,
  length_m     numeric(8,2) CHECK (length_m > 0),
  width_m      numeric(8,2) CHECK (width_m > 0),
  height_m     numeric(8,2) CHECK (height_m > 0),
  crop_id      uuid REFERENCES crops(id) ON DELETE SET NULL,
  growth_stage text,
  day_start    time NOT NULL DEFAULT '06:00',   -- local farm time; selects the day/night threshold profile
  day_end      time NOT NULL DEFAULT '20:00',
  notes        text,
  archived_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX greenhouses_farm_idx ON greenhouses(farm_id);
CREATE INDEX greenhouses_org_idx ON greenhouses(org_id);

-- ───────────────────────── Devices, sensors, measurements ─────────────────────────
CREATE TABLE metric_types (
  key        text PRIMARY KEY,
  name       text NOT NULL,
  unit       text NOT NULL,
  valid_min  double precision NOT NULL,   -- physical plausibility bounds: values outside are rejected as invalid
  valid_max  double precision NOT NULL,
  decimals   int NOT NULL DEFAULT 1,
  sort_order int NOT NULL DEFAULT 100,
  is_derived boolean NOT NULL DEFAULT false,
  is_diagnostic boolean NOT NULL DEFAULT false  -- battery / signal: device health, not growing conditions
);

CREATE TABLE devices (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id            uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  greenhouse_id     uuid REFERENCES greenhouses(id) ON DELETE SET NULL,
  device_uid        text NOT NULL UNIQUE CHECK (device_uid ~ '^[A-Za-z0-9_-]{4,64}$'),
  name              text NOT NULL,
  model             text,
  firmware_version  text,
  secret_hash       text NOT NULL,            -- scrypt hash of the device key (shown once at registration)
  secret_hint       text NOT NULL,            -- last 4 characters, to help identify which key is deployed
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active','disabled')),
  report_interval_s int NOT NULL DEFAULT 60 CHECK (report_interval_s BETWEEN 5 AND 86400),
  is_online         boolean NOT NULL DEFAULT false,
  last_seen_at      timestamptz,
  last_battery_pct  double precision,
  last_rssi_dbm     double precision,
  last_transport    text,
  last_ip           text,
  archived_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX devices_org_idx ON devices(org_id);
CREATE INDEX devices_greenhouse_idx ON devices(greenhouse_id);

CREATE TABLE device_connection_events (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id   uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  event       text NOT NULL CHECK (event IN ('online','offline','auth_failed','key_rotated')),
  transport   text,
  reason      text,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX device_conn_events_idx ON device_connection_events(device_id, occurred_at DESC);

CREATE TABLE sensors (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id             uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id          uuid REFERENCES devices(id) ON DELETE CASCADE,   -- NULL for derived (calculated) sensors
  greenhouse_id      uuid REFERENCES greenhouses(id) ON DELETE SET NULL,
  metric_key         text NOT NULL REFERENCES metric_types(key),
  name               text NOT NULL,
  is_active          boolean NOT NULL DEFAULT true,
  is_derived         boolean NOT NULL DEFAULT false,
  calibration_offset double precision NOT NULL DEFAULT 0,   -- value = raw * scale + offset
  calibration_scale  double precision NOT NULL DEFAULT 1,
  calibrated_at      timestamptz,
  calibration_notes  text,
  last_value         double precision,
  last_recorded_at   timestamptz,
  last_received_at   timestamptz,
  last_quality       text,
  created_at         timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sensors_device_metric_uq ON sensors(device_id, metric_key) WHERE device_id IS NOT NULL;
CREATE UNIQUE INDEX sensors_derived_uq ON sensors(greenhouse_id, metric_key) WHERE is_derived;
CREATE INDEX sensors_greenhouse_idx ON sensors(greenhouse_id);
CREATE INDEX sensors_org_idx ON sensors(org_id);

-- Raw measurements: range-partitioned by month on the measurement time. Old partitions are
-- dropped whole by the retention job (cheap, no table bloat). The primary key doubles as the
-- duplicate guard: a device re-sending the same (sensor, timestamp) is silently ignored.
CREATE TABLE measurements (
  sensor_id     uuid NOT NULL,
  recorded_at   timestamptz NOT NULL,
  greenhouse_id uuid,                        -- greenhouse at the time of measurement (devices can be moved)
  value         double precision NOT NULL,   -- calibrated value
  raw_value     double precision NOT NULL,
  quality       text NOT NULL DEFAULT 'good' CHECK (quality IN ('good','late','estimated')),
  source        text NOT NULL DEFAULT 'rest' CHECK (source IN ('rest','mqtt','derived','import')),
  received_at   timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (sensor_id, recorded_at)
) PARTITION BY RANGE (recorded_at);
CREATE INDEX measurements_greenhouse_time_idx ON measurements (greenhouse_id, recorded_at DESC);
CREATE TABLE measurements_default PARTITION OF measurements DEFAULT;

CREATE OR REPLACE FUNCTION ensure_measurement_partitions(months_back int, months_ahead int) RETURNS int
LANGUAGE plpgsql AS $$
DECLARE
  m date;
  part text;
  created int := 0;
BEGIN
  FOR m IN SELECT generate_series(
      date_trunc('month', now()) - make_interval(months => months_back),
      date_trunc('month', now()) + make_interval(months => months_ahead),
      interval '1 month')::date
  LOOP
    part := 'measurements_' || to_char(m, 'YYYY_MM');
    IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = part) THEN
      EXECUTE format('CREATE TABLE %I PARTITION OF measurements FOR VALUES FROM (%L) TO (%L)',
                     part, m::timestamptz, (m + interval '1 month')::timestamptz);
      created := created + 1;
    END IF;
  END LOOP;
  RETURN created;
END $$;
SELECT ensure_measurement_partitions(12, 3);

-- Hourly roll-up maintained at ingestion time: long-range charts and reports read this table.
CREATE TABLE measurement_hourly (
  sensor_id     uuid NOT NULL REFERENCES sensors(id) ON DELETE CASCADE,
  bucket        timestamptz NOT NULL,
  greenhouse_id uuid,
  n             int NOT NULL,
  sum_value     double precision NOT NULL,
  min_value     double precision NOT NULL,
  max_value     double precision NOT NULL,
  PRIMARY KEY (sensor_id, bucket)
);
CREATE INDEX measurement_hourly_gh_idx ON measurement_hourly (greenhouse_id, bucket DESC);

CREATE TABLE rejected_measurements (
  id          bigserial PRIMARY KEY,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  device_id   uuid NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  metric_key  text,
  raw_value   text,
  reason      text NOT NULL,
  recorded_at timestamptz,
  received_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX rejected_measurements_idx ON rejected_measurements(device_id, received_at DESC);

-- ───────────────────────── Thresholds, rules, alerts ─────────────────────────
CREATE TABLE thresholds (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  greenhouse_id          uuid NOT NULL REFERENCES greenhouses(id) ON DELETE CASCADE,
  metric_key             text NOT NULL REFERENCES metric_types(key),
  growth_stage           text,                 -- NULL = applies to every growth stage
  profile                text NOT NULL DEFAULT 'all' CHECK (profile IN ('all','day','night')),
  warn_min               double precision,     -- acceptable range = [warn_min, warn_max]
  warn_max               double precision,
  crit_min               double precision,     -- beyond these the alert is critical
  crit_max               double precision,
  delay_seconds          int NOT NULL DEFAULT 0 CHECK (delay_seconds BETWEEN 0 AND 86400),
  hysteresis             double precision NOT NULL DEFAULT 0 CHECK (hysteresis >= 0),
  reminder_minutes       int NOT NULL DEFAULT 0 CHECK (reminder_minutes BETWEEN 0 AND 10080),
  escalate_after_minutes int NOT NULL DEFAULT 0 CHECK (escalate_after_minutes BETWEEN 0 AND 10080),
  notify_channels        text[] NOT NULL DEFAULT ARRAY['in_app','push','email'],
  enabled                boolean NOT NULL DEFAULT true,
  updated_by             uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  CHECK (warn_min IS NULL OR warn_max IS NULL OR warn_min < warn_max),
  CHECK (crit_min IS NULL OR warn_min IS NULL OR crit_min <= warn_min),
  CHECK (crit_max IS NULL OR warn_max IS NULL OR crit_max >= warn_max),
  CHECK (COALESCE(warn_min, warn_max, crit_min, crit_max) IS NOT NULL)
);
CREATE UNIQUE INDEX thresholds_uq ON thresholds (greenhouse_id, metric_key, COALESCE(growth_stage, ''), profile);

-- Organisation-wide rules for device-health conditions.
CREATE TABLE alert_rules (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  kind                   text NOT NULL CHECK (kind IN ('device_offline','low_battery','missing_data','invalid_data')),
  enabled                boolean NOT NULL DEFAULT true,
  severity               text NOT NULL DEFAULT 'warning' CHECK (severity IN ('warning','critical')),
  params                 jsonb NOT NULL DEFAULT '{}',
  reminder_minutes       int NOT NULL DEFAULT 0,
  escalate_after_minutes int NOT NULL DEFAULT 0,
  notify_channels        text[] NOT NULL DEFAULT ARRAY['in_app','push','email'],
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, kind)
);

-- Per-sensor evaluation state, persisted so that alert delays survive a server restart.
CREATE TABLE sensor_alert_state (
  sensor_id     uuid PRIMARY KEY REFERENCES sensors(id) ON DELETE CASCADE,
  level         text NOT NULL DEFAULT 'normal',
  pending_level text,
  pending_since timestamptz,
  updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE alerts (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id                 uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  greenhouse_id          uuid REFERENCES greenhouses(id) ON DELETE SET NULL,
  device_id              uuid REFERENCES devices(id) ON DELETE SET NULL,
  sensor_id              uuid REFERENCES sensors(id) ON DELETE SET NULL,
  kind                   text NOT NULL CHECK (kind IN ('threshold_high','threshold_low','device_offline','low_battery','missing_data','invalid_data')),
  metric_key             text REFERENCES metric_types(key),
  severity               text NOT NULL CHECK (severity IN ('warning','critical')),
  status                 text NOT NULL DEFAULT 'open' CHECK (status IN ('open','acknowledged','resolved')),
  dedupe_key             text NOT NULL,
  trigger_value          double precision,
  peak_value             double precision,
  last_value             double precision,
  limit_value            double precision,
  first_abnormal_at      timestamptz,
  opened_at              timestamptz NOT NULL DEFAULT now(),
  acknowledged_at        timestamptz,
  acknowledged_by        uuid REFERENCES users(id) ON DELETE SET NULL,
  ack_note               text,
  resolved_at            timestamptz,
  resolved_by            uuid REFERENCES users(id) ON DELETE SET NULL,
  resolution             text CHECK (resolution IN ('auto','manual')),
  resolution_note        text,
  notify_channels        text[] NOT NULL DEFAULT ARRAY['in_app'],
  reminder_minutes       int NOT NULL DEFAULT 0,
  escalate_after_minutes int NOT NULL DEFAULT 0,
  last_notified_at       timestamptz,
  reminder_count         int NOT NULL DEFAULT 0,
  escalated_at           timestamptz
);
-- Deduplication: at most one unresolved alert per condition.
CREATE UNIQUE INDEX alerts_active_dedupe_uq ON alerts(dedupe_key) WHERE status <> 'resolved';
CREATE INDEX alerts_org_status_idx ON alerts(org_id, status, opened_at DESC);
CREATE INDEX alerts_greenhouse_idx ON alerts(greenhouse_id, opened_at DESC);

CREATE TABLE alert_events (
  id          bigserial PRIMARY KEY,
  alert_id    uuid NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  org_id      uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  type        text NOT NULL CHECK (type IN ('opened','severity_changed','reminder','escalated','acknowledged','resolved','recovered')),
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  data        jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX alert_events_alert_idx ON alert_events(alert_id, occurred_at);

-- ───────────────────────── Notifications ─────────────────────────
CREATE TABLE notifications (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         uuid REFERENCES users(id) ON DELETE CASCADE,
  alert_id        uuid REFERENCES alerts(id) ON DELETE CASCADE,
  channel         text NOT NULL CHECK (channel IN ('in_app','push','email','sms','telegram')),
  kind            text NOT NULL CHECK (kind IN ('alert','reminder','escalation','recovery','test','password_reset','system')),
  severity        text,
  title           text NOT NULL,
  body            text NOT NULL,
  data            jsonb NOT NULL DEFAULT '{}',
  destination     text,
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','simulated','failed','suppressed')),
  is_simulated    boolean NOT NULL DEFAULT false,   -- true = no real external delivery took place
  attempts        int NOT NULL DEFAULT 0,
  max_attempts    int NOT NULL DEFAULT 5,
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  sent_at         timestamptz,
  read_at         timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notifications_pending_idx ON notifications(next_attempt_at) WHERE status = 'pending';
CREATE INDEX notifications_user_idx ON notifications(user_id, channel, created_at DESC);
CREATE INDEX notifications_org_idx ON notifications(org_id, created_at DESC);

CREATE TABLE notification_attempts (
  id              bigserial PRIMARY KEY,
  notification_id uuid NOT NULL REFERENCES notifications(id) ON DELETE CASCADE,
  attempt_no      int NOT NULL,
  provider        text NOT NULL,
  status          text NOT NULL CHECK (status IN ('success','simulated','failed')),
  is_simulated    boolean NOT NULL DEFAULT false,
  provider_ref    text,
  error           text,
  duration_ms     int,
  attempted_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX notification_attempts_idx ON notification_attempts(notification_id, attempt_no);

CREATE TABLE notification_preferences (
  user_id      uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  channel      text NOT NULL CHECK (channel IN ('in_app','push','email','sms','telegram')),
  enabled      boolean NOT NULL DEFAULT true,
  min_severity text NOT NULL DEFAULT 'warning' CHECK (min_severity IN ('warning','critical')),
  PRIMARY KEY (user_id, channel)
);

CREATE TABLE push_subscriptions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint        text NOT NULL UNIQUE,
  p256dh          text NOT NULL,
  auth            text NOT NULL,
  user_agent      text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_success_at timestamptz
);

-- ───────────────────────── Audit, settings ─────────────────────────
CREATE TABLE audit_logs (
  id          bigserial PRIMARY KEY,
  org_id      uuid REFERENCES organizations(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  actor       text,                       -- e-mail (or attempted e-mail) at the time of the event
  action      text NOT NULL,
  entity_type text,
  entity_id   text,
  ip          text,
  user_agent  text,
  details     jsonb NOT NULL DEFAULT '{}',
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_org_idx ON audit_logs(org_id, occurred_at DESC);

CREATE TABLE system_settings (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id     uuid REFERENCES organizations(id) ON DELETE CASCADE,  -- NULL = platform default
  key        text NOT NULL,
  value      jsonb NOT NULL,
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX system_settings_uq ON system_settings (COALESCE(org_id, '00000000-0000-0000-0000-000000000000'::uuid), key);
