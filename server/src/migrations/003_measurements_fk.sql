-- 003_measurements_fk.sql : raw measurements must disappear with their sensor (and therefore
-- with their organisation). Without this, deleting a tenant left its measurements behind.
DELETE FROM measurements m WHERE NOT EXISTS (SELECT 1 FROM sensors s WHERE s.id = m.sensor_id);
ALTER TABLE measurements
  ADD CONSTRAINT measurements_sensor_fk FOREIGN KEY (sensor_id) REFERENCES sensors(id) ON DELETE CASCADE;
