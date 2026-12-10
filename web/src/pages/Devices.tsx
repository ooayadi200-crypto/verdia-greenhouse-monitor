import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Copy, KeyRound, Plus } from 'lucide-react';
import { api, useFetch, useI18n, useLiveRefresh, useMetricName, useMetrics, useSession, useToast } from '../lib';
import { Empty, Field, FormError, Loadable, Modal, PageHead, Panel, StatusBadge, Tabs, useAction } from '../ui';

const EVENT_LABEL: Record<string, string> = { online: 'Connected', offline: 'Went offline', auth_failed: 'Rejected: wrong key or disabled', key_rotated: 'Key replaced' };
const REASON_LABEL: Record<string, string> = {
  out_of_range: 'Value outside the physically possible range', not_a_number: 'Not a number', unknown_metric: 'Unknown measurement type',
  timestamp_in_future: 'Timestamp in the future', timestamp_too_old: 'Timestamp too old', invalid_timestamp: 'Unreadable timestamp',
};

/** Shows a freshly issued device key exactly once. */
function KeyReveal({ uid, deviceKey, onClose }: { uid: string; deviceKey: string; onClose: () => void }) {
  const { t } = useI18n();
  const toast = useToast();
  const copy = (text: string) => navigator.clipboard.writeText(text).then(() => toast.ok(t('Copied')), () => toast.fail(t('Could not copy. Select the text and copy it by hand.')));
  return (
    <Modal title={t('Save this device key now')} onClose={onClose} footer={<button className="btn primary" onClick={onClose}>{t('I have saved the key')}</button>}>
      <div className="notice warn"><KeyRound size={18} /><div>{t('This key is shown only once. Put it in the device configuration now. If it is lost, replace it with a new one.')}</div></div>
      <Field label={t('Device ID')}><div className="row" style={{ flexWrap: 'nowrap' }}><input className="input num" readOnly value={uid} /><button type="button" className="btn icon" aria-label={t('Copy')} onClick={() => copy(uid)}><Copy size={18} /></button></div></Field>
      <Field label={t('Device key')}><div className="row" style={{ flexWrap: 'nowrap' }}><input className="input num" readOnly value={deviceKey} /><button type="button" className="btn icon" aria-label={t('Copy')} onClick={() => copy(deviceKey)}><Copy size={18} /></button></div></Field>
    </Modal>
  );
}

function RegisterForm({ greenhouses, onClose, onDone }: { greenhouses: any[]; onClose: () => void; onDone: (r: { deviceUid: string; deviceKey: string }) => void }) {
  const { t } = useI18n();
  const metrics = useMetrics();
  const metricName = useMetricName();
  const { busy, run, formError, fieldErrors } = useAction();
  const [f, setF] = useState({ name: '', deviceUid: '', greenhouseId: '', model: '', reportIntervalS: '60' });
  const [picked, setPicked] = useState<string[]>(['air_temperature', 'humidity']);
  const set = (k: keyof typeof f) => (e: any) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const res = await run(() => api('/devices', { body: {
      name: f.name, deviceUid: f.deviceUid || undefined, greenhouseId: f.greenhouseId || null, model: f.model || null,
      reportIntervalS: Number(f.reportIntervalS) || 60, metrics: picked } }));
    if (res) onDone(res);
  };
  return (
    <Modal title={t('Register a sensor node')} onClose={onClose} onSubmit={submit}
      footer={<><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy}>{t('Register sensor node')}</button></>}>
      <FormError message={formError} />
      <div className="form-grid">
        <Field label={t('Name')} error={fieldErrors.name}><input className="input" required value={f.name} onChange={set('name')} placeholder={t('e.g. Climate node, north end')} /></Field>
        <Field label={t('Greenhouse')}><select className="input" value={f.greenhouseId} onChange={set('greenhouseId')}>
          <option value="">{t('Not installed yet')}</option>{greenhouses.map((g) => <option key={g.id} value={g.id}>{g.farm_name} / {g.name}</option>)}</select></Field>
      </div>
      <div className="form-grid">
        <Field label={t('Device ID')} hint={t('Leave empty to generate one.')} error={fieldErrors.deviceUid}><input className="input num" value={f.deviceUid} onChange={set('deviceUid')} /></Field>
        <Field label={t('Hardware model')}><input className="input" value={f.model} onChange={set('model')} placeholder="ESP32 + SHT31" /></Field>
        <Field label={t('Sends data every (seconds)')} hint={t('Used to detect a silent node.')} error={fieldErrors.reportIntervalS}><input className="input" inputMode="numeric" value={f.reportIntervalS} onChange={set('reportIntervalS')} /></Field>
      </div>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 550, fontSize: '0.875rem', marginBottom: 4 }}>{t('Sensors on this node')}</legend>
        <p className="muted small">{t('Other sensors are added automatically the first time the node reports them.')}</p>
        <div className="row" style={{ gap: '0 18px' }}>
          {Object.values(metrics).filter((m) => !m.is_derived).map((m) => (
            <label className="check" key={m.key}><input type="checkbox" checked={picked.includes(m.key)}
              onChange={(e) => setPicked(e.target.checked ? [...picked, m.key] : picked.filter((x) => x !== m.key))} />{metricName(m.key)}</label>
          ))}
        </div>
      </fieldset>
    </Modal>
  );
}

function DeviceModal({ id, greenhouses, onClose, onChanged, onKey }: { id: string; greenhouses: any[]; onClose: () => void; onChanged: () => void; onKey: (r: any) => void }) {
  const { t, num, ago, dateTime } = useI18n();
  const { can } = useSession();
  const metricName = useMetricName();
  const d = useFetch<any>(`/devices/${id}`);
  const act = useAction();
  const [tab, setTab] = useState<'sensors' | 'settings' | 'history' | 'rejected'>('sensors');
  const manage = can('devices.manage');
  const dev = d.data?.device;
  const [f, setF] = useState<any>(null);
  useEffect(() => { if (dev && !f) setF({ name: dev.name, greenhouseId: dev.greenhouse_id ?? '', reportIntervalS: String(dev.report_interval_s), status: dev.status }); }, [dev, f]);
  const [cal, setCal] = useState<Record<string, { offset: string; scale: string; notes: string }>>({});

  const save = async () => {
    const ok = await act.run(() => api(`/devices/${id}`, { method: 'PATCH', body: { name: f.name, greenhouseId: f.greenhouseId || null, reportIntervalS: Number(f.reportIntervalS), status: f.status } }), t('Sensor node saved'));
    if (ok) { d.reload(); onChanged(); }
  };
  const rotate = async () => {
    if (!window.confirm(t('Replace the key? The node stops sending data until it is configured with the new key.'))) return;
    const res = await act.run(() => api(`/devices/${id}/rotate-key`, { body: {} }));
    if (res) onKey(res);
  };
  const archive = async () => {
    if (!window.confirm(t('Archive this sensor node? It will no longer be able to send data.'))) return;
    const ok = await act.run(() => api(`/devices/${id}/archive`, { body: {} }), t('Sensor node archived'));
    if (ok) { onChanged(); onClose(); }
  };
  const saveSensor = async (s: any, patch: any, msg: string) => { const ok = await act.run(() => api(`/sensors/${s.id}`, { method: 'PATCH', body: patch }), msg); if (ok) d.reload(); };

  return (
    <Modal title={dev?.name ?? t('Sensor node')} onClose={onClose}>
      <Loadable loading={d.loading} error={d.error}>
        {dev && f && <>
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <div className="muted small num">{dev.device_uid}{dev.model ? `, ${dev.model}` : ''}{dev.firmware_version ? `, v${dev.firmware_version}` : ''}</div>
            <StatusBadge status={dev.is_online ? 'online' : 'offline'} />
          </div>
          <div className="muted small">{t('Last seen {when}', { when: ago(dev.last_seen_at) })}{dev.last_transport ? `, ${dev.last_transport.toUpperCase()}` : ''}{` , ${t('key ending in {hint}', { hint: dev.secret_hint })}`}</div>
          <FormError message={act.formError} />
          <Tabs value={tab} onChange={setTab} items={[{ id: 'sensors', label: t('Sensors') }, ...(manage ? [{ id: 'settings' as const, label: t('Settings') }] : []),
            { id: 'history', label: t('Connection history') }, { id: 'rejected', label: t('Rejected readings') }]} />

          {tab === 'sensors' && (d.data.sensors.length === 0 ? <Empty title={t('No sensors yet')}>{t('Sensors appear when the node sends its first readings.')}</Empty> : d.data.sensors.map((s: any) => {
            const c = cal[s.id] ?? { offset: String(s.calibration_offset), scale: String(s.calibration_scale), notes: s.calibration_notes ?? '' };
            return (
              <div key={s.id} className="reading">
                <div className="reading-top">
                  <span style={{ fontWeight: 600 }}>{metricName(s.metric_key)}</span>
                  <span className="num">{num(s.last_value, s.decimals)} {s.unit}</span>
                </div>
                <div className="reading-meta"><span>{s.last_recorded_at ? dateTime(s.last_recorded_at) : t('No data yet')}</span>
                  <span>{s.calibrated_at ? t('Calibrated {when}', { when: ago(s.calibrated_at) }) : t('Not calibrated')}</span></div>
                {manage && <>
                  <div className="form-grid">
                    <Field label={t('Correction offset')} hint={t('Added to each reading.')}><input className="input" inputMode="decimal" value={c.offset} onChange={(e) => setCal({ ...cal, [s.id]: { ...c, offset: e.target.value } })} /></Field>
                    <Field label={t('Correction factor')} hint={t('Each reading is multiplied by this.')}><input className="input" inputMode="decimal" value={c.scale} onChange={(e) => setCal({ ...cal, [s.id]: { ...c, scale: e.target.value } })} /></Field>
                  </div>
                  <Field label={t('Calibration note')}><input className="input" value={c.notes} onChange={(e) => setCal({ ...cal, [s.id]: { ...c, notes: e.target.value } })} /></Field>
                  <div className="row">
                    <button className="btn sm" disabled={act.busy} onClick={() => saveSensor(s, { calibrationOffset: Number(c.offset), calibrationScale: Number(c.scale), calibrationNotes: c.notes || null }, t('Calibration saved'))}>{t('Save calibration')}</button>
                    <button className="btn ghost sm" disabled={act.busy} onClick={() => saveSensor(s, { isActive: !s.is_active }, s.is_active ? t('Sensor turned off') : t('Sensor turned on'))}>{s.is_active ? t('Turn this sensor off') : t('Turn this sensor on')}</button>
                  </div>
                </>}
              </div>
            );
          }))}

          {tab === 'settings' && manage && <>
            <Field label={t('Name')}><input className="input" value={f.name} onChange={(e) => setF({ ...f, name: e.target.value })} /></Field>
            <div className="form-grid">
              <Field label={t('Greenhouse')} hint={t('Moving a node closes its open alerts. Past readings stay with the old greenhouse.')}>
                <select className="input" value={f.greenhouseId} onChange={(e) => setF({ ...f, greenhouseId: e.target.value })}>
                  <option value="">{t('Not installed yet')}</option>{greenhouses.map((g) => <option key={g.id} value={g.id}>{g.farm_name} / {g.name}</option>)}</select></Field>
              <Field label={t('Sends data every (seconds)')}><input className="input" inputMode="numeric" value={f.reportIntervalS} onChange={(e) => setF({ ...f, reportIntervalS: e.target.value })} /></Field>
              <Field label={t('Data from this node')}><select className="input" value={f.status} onChange={(e) => setF({ ...f, status: e.target.value })}>
                <option value="active">{t('Accepted')}</option><option value="disabled">{t('Refused')}</option></select></Field>
            </div>
            <div className="row"><button className="btn primary" disabled={act.busy} onClick={save}>{t('Save changes')}</button>
              <button className="btn" disabled={act.busy} onClick={rotate}><KeyRound size={18} />{t('Replace key')}</button>
              <button className="btn danger" disabled={act.busy} onClick={archive}>{t('Archive sensor node')}</button></div>
          </>}

          {tab === 'history' && (d.data.connections.length === 0 ? <Empty title={t('No connection events yet')} /> : (
            <ul className="timeline">{d.data.connections.map((c: any, i: number) => (
              <li key={i}><div>{t(EVENT_LABEL[c.event] ?? c.event)}{c.transport ? ` (${c.transport.toUpperCase()})` : ''}</div><div className="muted small">{dateTime(c.occurred_at)}</div></li>
            ))}</ul>
          ))}

          {tab === 'rejected' && (d.data.rejected.length === 0 ? <Empty title={t('No rejected readings')}>{t('Every reading from this node passed validation.')}</Empty> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t('Received')}</th><th>{t('Measurement')}</th><th>{t('Value sent')}</th><th>{t('Why it was rejected')}</th></tr></thead>
              <tbody>{d.data.rejected.map((r: any, i: number) => (
                <tr key={i}><td className="small">{dateTime(r.received_at)}</td><td>{metricName(r.metric_key) || '–'}</td><td className="num">{r.raw_value}</td><td>{t(REASON_LABEL[r.reason] ?? r.reason)}</td></tr>
              ))}</tbody></table></div>
          ))}
        </>}
      </Loadable>
    </Modal>
  );
}

export function Devices() {
  const { t, num, ago } = useI18n();
  const { can } = useSession();
  const [params, setParams] = useSearchParams();
  const devices = useFetch<{ devices: any[] }>('/devices');
  const ghs = useFetch<{ greenhouses: any[] }>('/greenhouses');
  useLiveRefresh(['device'], devices.reload, 3000);
  const [register, setRegister] = useState(false);
  const [key, setKey] = useState<{ deviceUid: string; deviceKey: string } | null>(null);
  const open = params.get('open');
  const list = devices.data?.devices ?? [];
  return (
    <>
      <PageHead title={t('Sensors')} sub={t('The sensor nodes that send measurements, and whether they are connected.')}>
        {can('devices.manage') && <button className="btn primary" onClick={() => setRegister(true)}><Plus size={18} />{t('Register a sensor node')}</button>}
      </PageHead>
      <Loadable loading={devices.loading} error={devices.error}>
        <Panel flush>
          {list.length === 0 ? <Empty title={t('No sensor nodes yet')}>{t('Register a node to get its device ID and key, then configure your hardware with them.')}</Empty> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t('Sensor node')}</th><th>{t('Greenhouse')}</th><th>{t('Connection')}</th><th>{t('Last seen')}</th><th className="n">{t('Battery')}</th><th className="n">{t('Signal')}</th><th className="n">{t('Sensors')}</th></tr></thead>
              <tbody>{list.map((d) => (
                <tr key={d.id}>
                  <td><button className="btn ghost sm" style={{ paddingInline: 0, fontWeight: 600, color: 'var(--link)' }} onClick={() => setParams({ open: d.id })}>{d.name}</button><div className="muted small num">{d.device_uid}</div></td>
                  <td>{d.greenhouse_name ? <>{d.greenhouse_name}<div className="muted small">{d.farm_name}</div></> : <span className="badge plain">{t('Not installed yet')}</span>}</td>
                  <td>{d.status === 'disabled' ? <span className="badge plain">{t('Refused')}</span> : <StatusBadge status={d.is_online ? 'online' : 'offline'} />}</td>
                  <td className="small">{ago(d.last_seen_at)}</td>
                  <td className="n num" style={d.last_battery_pct != null && d.last_battery_pct <= 20 ? { color: 'var(--crit)', fontWeight: 650 } : undefined}>{d.last_battery_pct == null ? '' : `${num(d.last_battery_pct, 0)} %`}</td>
                  <td className="n num">{d.last_rssi_dbm == null ? '' : `${num(d.last_rssi_dbm, 0)} dBm`}</td>
                  <td className="n num">{d.sensor_count}</td>
                </tr>
              ))}</tbody></table></div>
          )}
        </Panel>
      </Loadable>
      {register && <RegisterForm greenhouses={ghs.data?.greenhouses ?? []} onClose={() => setRegister(false)} onDone={(r) => { setRegister(false); setKey(r); devices.reload(); }} />}
      {open && !key && <DeviceModal id={open} greenhouses={ghs.data?.greenhouses ?? []} onClose={() => setParams({})} onChanged={devices.reload} onKey={(r) => { setParams({}); setKey(r); }} />}
      {key && <KeyReveal uid={key.deviceUid} deviceKey={key.deviceKey} onClose={() => setKey(null)} />}
    </>
  );
}
