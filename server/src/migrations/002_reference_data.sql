-- 002_reference_data.sql : roles, permissions, measurement types, crop catalogue, platform defaults.

INSERT INTO roles (key, name, rank) VALUES
  ('admin',    'Administrator', 40),
  ('manager',  'Farm manager',  30),
  ('operator', 'Operator',      20),
  ('viewer',   'Read-only',     10);

INSERT INTO permissions (key, description) VALUES
  ('org.manage',        'Edit organisation profile and settings'),
  ('users.manage',      'Create, edit, deactivate users and assign farms'),
  ('farms.read',        'View farms, greenhouses, devices and measurements'),
  ('farms.manage',      'Create, edit and archive farms'),
  ('greenhouses.manage','Create, edit and archive greenhouses'),
  ('devices.manage',    'Register devices, rotate keys, edit sensors and calibration'),
  ('thresholds.manage', 'Configure environmental thresholds and alert rules'),
  ('alerts.read',       'View alerts and their history'),
  ('alerts.acknowledge','Acknowledge alerts'),
  ('alerts.resolve',    'Manually resolve alerts'),
  ('reports.read',      'View historical analysis and reports'),
  ('reports.export',    'Export measurements and reports'),
  ('audit.read',        'View the security audit log'),
  ('notifications.admin','View organisation-wide notification delivery log');

INSERT INTO role_permissions (role_key, permission_key)
SELECT 'admin', key FROM permissions;

INSERT INTO role_permissions (role_key, permission_key) VALUES
  ('manager','farms.read'), ('manager','farms.manage'), ('manager','greenhouses.manage'),
  ('manager','devices.manage'), ('manager','thresholds.manage'), ('manager','alerts.read'),
  ('manager','alerts.acknowledge'), ('manager','alerts.resolve'), ('manager','reports.read'),
  ('manager','reports.export'), ('manager','notifications.admin'),
  ('operator','farms.read'), ('operator','alerts.read'), ('operator','alerts.acknowledge'),
  ('operator','alerts.resolve'), ('operator','reports.read'), ('operator','reports.export'),
  ('viewer','farms.read'), ('viewer','alerts.read'), ('viewer','reports.read');

-- valid_min / valid_max are physical plausibility bounds used to reject broken-sensor values.
-- They are NOT agronomic recommendations.
INSERT INTO metric_types (key, name, unit, valid_min, valid_max, decimals, sort_order, is_derived, is_diagnostic) VALUES
  ('air_temperature',  'Air temperature',        '°C',      -40,    85, 1, 10, false, false),
  ('humidity',         'Relative humidity',      '%',         0,   100, 0, 20, false, false),
  ('vpd',              'Vapor pressure deficit', 'kPa',       0,    10, 2, 30, true,  false),
  ('soil_temperature', 'Soil temperature',       '°C',      -20,    70, 1, 40, false, false),
  ('soil_moisture',    'Soil moisture',          '%',         0,   100, 0, 50, false, false),
  ('co2',              'CO₂ concentration',      'ppm',       0, 10000, 0, 60, false, false),
  ('light',            'Light intensity',        'lux',       0,200000, 0, 70, false, false),
  ('par',              'PAR',                    'µmol/m²/s', 0,  3000, 0, 80, false, false),
  ('ec',               'Electrical conductivity','mS/cm',     0,    20, 2, 90, false, false),
  ('ph',               'pH',                     'pH',        0,    14, 2,100, false, false),
  ('water_level',      'Water tank level',       '%',         0,   100, 0,110, false, false),
  ('pressure',         'Atmospheric pressure',   'hPa',     300,  1100, 0,120, false, false),
  ('battery',          'Sensor battery',         '%',         0,   100, 0,200, false, true),
  ('rssi',             'Signal strength',        'dBm',    -130,     0, 0,210, false, true);

INSERT INTO crops (org_id, name, growth_stages) VALUES
  (NULL, 'Tomato',     ARRAY['seedling','vegetative','flowering','fruiting']),
  (NULL, 'Cucumber',   ARRAY['seedling','vegetative','flowering','fruiting']),
  (NULL, 'Pepper',     ARRAY['seedling','vegetative','flowering','fruiting']),
  (NULL, 'Lettuce',    ARRAY['seedling','vegetative','mature']),
  (NULL, 'Strawberry', ARRAY['establishment','vegetative','flowering','fruiting']),
  (NULL, 'Basil',      ARRAY['seedling','vegetative','mature']);

INSERT INTO system_settings (org_id, key, value) VALUES
  (NULL, 'retention.raw_measurement_days',  '400'),
  (NULL, 'retention.rejected_days',         '30'),
  (NULL, 'retention.notification_days',     '180'),
  (NULL, 'retention.audit_days',            '730'),
  (NULL, 'ingest.max_future_seconds',       '300'),
  (NULL, 'ingest.max_age_days',             '30'),
  (NULL, 'ingest.late_after_seconds',       '900'),
  (NULL, 'notifications.max_per_user_per_10min', '12');
