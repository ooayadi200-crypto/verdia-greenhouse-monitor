import { useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Archive, ArchiveRestore, BatteryLow, BatteryMedium, Pencil, Plus, Signal, Trash2 } from 'lucide-react';
import { api, levelTone, useFetch, useI18n, useLiveRefresh, useMetricName, useMetrics, useSession } from '../lib';
import { Empty, Field, FormError, Loadable, Modal, numOrNull, PageHead, Panel, RangeBar, Segmented, SeverityIcon, StatusBadge, Tabs, useAction } from '../ui';
import { LineChart } from '../charts';
import { GreenhouseForm } from './Greenhouses';
import { useAlertTitle } from './Dashboard';

const RANGES = [{ id: '6h', h: 6 }, { id: '24h', h: 24 }, { id: '7d', h: 168 }, { id: '30d', h: 720 }] as const;
const LEVEL_LABEL: Record<string, string> = { normal: 'Within limits', warn_low: 'Too low', warn_high: 'Too high', crit_low: 'Critically low', crit_high: 'Critically high' };
const CHANNEL_LABEL: Record<string, string> = { in_app: 'In the app', push: 'Push notification', email: 'E-mail', sms: 'SMS', telegram: 'Telegram' };
export { CHANNEL_LABEL };

export function ThresholdForm({ greenhouseId, threshold, stages, onClose, onSaved }: { greenhouseId: string; threshold?: any; stages: string[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useI18n();
  const metrics = useMetrics();
  const metricName = useMetricName();
  const settings = useFetch<any>('/settings');
  const { busy, run, formError } = useAction();
  const th = threshold;
  const s = (v: any) => (v === null || v === undefined ? '' : String(v));
  const [f, setF] = useState({
    metricKey: th?.metric_key ?? 'air_temperature', growthStage: th?.growth_stage ?? '', profile: th?.profile ?? 'all',
    warnMin: s(th?.warn_min), warnMax: s(th?.warn_max), critMin: s(th?.crit_min), critMax: s(th?.crit_max),
    delayMinutes: s(th ? th.delay_seconds / 60 : 0), hysteresis: s(th?.hysteresis ?? 0),
    reminderMinutes: th ? s(th.reminder_minutes) : '', escalateAfterMinutes: th ? s(th.escalate_after_minutes) : '',
    notifyChannels: (th?.notify_channels ?? ['in_app', 'push', 'email']) as string[], enabled: th?.enabled ?? true,
  });
  const set = (k: keyof typeof f) => (e: any) => setF({ ...f, [k]: e.target.value });
  const unit = metrics[f.metricKey]?.unit ?? '';
  const defaults = settings.data?.organization ?? {};
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = {
      metricKey: f.metricKey, growthStage: f.growthStage || null, profile: f.profile,
      warnMin: numOrNull(f.warnMin), warnMax: numOrNull(f.warnMax), critMin: numOrNull(f.critMin), critMax: numOrNull(f.critMax),
      delaySeconds: Math.round((numOrNull(f.delayMinutes) ?? 0) * 60), hysteresis: numOrNull(f.hysteresis) ?? 0,
      reminderMinutes: numOrNull(f.reminderMinutes) ?? defaults['alerts.default_reminder_minutes'] ?? 0,
      escalateAfterMinutes: numOrNull(f.escalateAfterMinutes) ?? defaults['alerts.default_escalate_minutes'] ?? 0,
      notifyChannels: f.notifyChannels, enabled: f.enabled,
    };
    const ok = await run(() => api(th ? `/thresholds/${th.id}` : `/greenhouses/${greenhouseId}/thresholds`, { method: th ? 'PATCH' : 'POST', body }), t('Limits saved'));
    if (ok) { onSaved(); onClose(); }
  };
  const lim = (k: 'critMin' | 'warnMin' | 'warnMax' | 'critMax', label: string) => (
    <Field label={`${label} (${unit})`}><input className="input" inputMode="decimal" value={f[k]} onChange={set(k)} placeholder={t('No limit')} /></Field>
  );
  return (
    <Modal title={th ? t('Edit limits') : t('Add limits')} onClose={onClose} onSubmit={submit}
      footer={<><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy || f.notifyChannels.length === 0}>{t('Save limits')}</button></>}>
      <FormError message={formError} />
      <div className="form-grid">
        <Field label={t('Measurement')}><select className="input" value={f.metricKey} onChange={set('metricKey')} disabled={!!th}>
          {Object.values(metrics).filter((m) => !m.is_diagnostic).map((m) => <option key={m.key} value={m.key}>{metricName(m.key)}</option>)}</select></Field>
        <Field label={t('Applies during')}><select className="input" value={f.profile} onChange={set('profile')}>
          <option value="all">{t('Day and night')}</option><option value="day">{t('Day only')}</option><option value="night">{t('Night only')}</option></select></Field>
        <Field label={t('Growth stage')}><select className="input" value={f.growthStage} onChange={set('growthStage')}>
          <option value="">{t('Every stage')}</option>{stages.map((x) => <option key={x} value={x}>{t(x)}</option>)}</select></Field>
      </div>
      <div>
        <h3 style={{ marginBottom: 8 }}>{t('Acceptable range')}</h3>
        <div className="form-grid">{lim('warnMin', t('Minimum'))}{lim('warnMax', t('Maximum'))}</div>
      </div>
      <div>
        <h3 style={{ marginBottom: 4 }}>{t('Critical limits')}</h3>
        <p className="muted small" style={{ marginBottom: 8 }}>{t('Beyond these values the alert is marked critical.')}</p>
        <div className="form-grid">{lim('critMin', t('Critical minimum'))}{lim('critMax', t('Critical maximum'))}</div>
      </div>
      <RangeBar value={numOrNull(f.warnMin) !== null && numOrNull(f.warnMax) !== null ? (Number(f.warnMin) + Number(f.warnMax)) / 2 : numOrNull(f.warnMax) ?? numOrNull(f.warnMin)}
        limits={{ warnMin: numOrNull(f.warnMin), warnMax: numOrNull(f.warnMax), critMin: numOrNull(f.critMin), critMax: numOrNull(f.critMax) }} ticks />
      <div className="form-grid">
        <Field label={t('Wait before alerting (minutes)')} hint={t('Ignores short excursions, such as a door being opened.')}><input className="input" inputMode="decimal" value={f.delayMinutes} onChange={set('delayMinutes')} /></Field>
        <Field label={`${t('Recovery margin')} (${unit})`} hint={t('The value must come back inside the limit by this much before the alert clears.')}><input className="input" inputMode="decimal" value={f.hysteresis} onChange={set('hysteresis')} /></Field>
      </div>
      <div className="form-grid">
        <Field label={t('Remind every (minutes)')} hint={t('While nobody has acknowledged the alert. 0 turns reminders off.')}><input className="input" inputMode="numeric" value={f.reminderMinutes} onChange={set('reminderMinutes')} placeholder={String(defaults['alerts.default_reminder_minutes'] ?? 0)} /></Field>
        <Field label={t('Escalate after (minutes)')} hint={t('Notifies managers and administrators. 0 turns escalation off.')}><input className="input" inputMode="numeric" value={f.escalateAfterMinutes} onChange={set('escalateAfterMinutes')} placeholder={String(defaults['alerts.default_escalate_minutes'] ?? 0)} /></Field>
      </div>
      <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
        <legend style={{ fontWeight: 550, fontSize: '0.875rem', marginBottom: 4 }}>{t('Notify through')}</legend>
        <div className="row" style={{ gap: '0 18px' }}>
          {Object.keys(CHANNEL_LABEL).map((c) => (
            <label className="check" key={c}><input type="checkbox" checked={f.notifyChannels.includes(c)}
              onChange={(e) => setF({ ...f, notifyChannels: e.target.checked ? [...f.notifyChannels, c] : f.notifyChannels.filter((x) => x !== c) })} />{t(CHANNEL_LABEL[c])}</label>
          ))}
        </div>
      </fieldset>
      <label className="check"><input type="checkbox" checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />{t('These limits are active')}</label>
    </Modal>
  );
}

export function GreenhouseDetail() {
  const { id } = useParams();
  const navigate = useNavigate();
  const { t, num, ago, dateTime } = useI18n();
  const { can } = useSession();
  const metrics = useMetrics();
  const metricName = useMetricName();
  const alertTitle = useAlertTitle();
  const detail = useFetch<any>(`/greenhouses/${id}`);
  const thresholds = useFetch<{ thresholds: any[] }>(`/greenhouses/${id}/thresholds`);
  const farms = useFetch<{ farms: any[] }>('/farms');
  useLiveRefresh(['measurement', 'alert', 'device'], detail.reload, 4000);
  const [tab, setTab] = useState<'conditions' | 'limits' | 'sensors'>('conditions');
  const [metric, setMetric] = useState<string | null>(null);
  const [range, setRange] = useState<(typeof RANGES)[number]['id']>('24h');
  const [edit, setEdit] = useState(false);
  const [thModal, setThModal] = useState<any | null>(null);
  const act = useAction();

  const g = detail.data?.greenhouse;
  const readings: any[] = g?.readings ?? [];
  const chartMetric = metric && readings.some((r) => r.metric === metric) ? metric : readings.find((r) => !metrics[r.metric]?.is_diagnostic)?.metric;
  const hours = RANGES.find((r) => r.id === range)!.h;
  const from = new Date(Math.floor(Date.now() / 60000) * 60000 - hours * 3600_000).toISOString();
  const series = useFetch<any>(chartMetric ? `/measurements/series?metric=${chartMetric}&greenhouseIds=${id}&from=${from}` : null);
  useLiveRefresh(['measurement'], series.reload, 30_000);
  const chartLimits = readings.find((r) => r.metric === chartMetric)?.limits ?? null;

  const toggleArchive = async () => {
    const ok = await act.run(() => api(`/greenhouses/${id}/${g.archived_at ? 'restore' : 'archive'}`, { body: {} }), g.archived_at ? t('Greenhouse restored') : t('Greenhouse archived'));
    if (ok && !g.archived_at) navigate('/greenhouses'); else detail.reload();
  };
  const removeThreshold = async (th: any) => {
    if (!window.confirm(t('Delete these limits? Alerts they raised will be resolved.'))) return;
    await act.run(() => api(`/thresholds/${th.id}`, { method: 'DELETE' }), t('Limits deleted'));
    thresholds.reload();
  };

  return (
    <Loadable loading={detail.loading} error={detail.error}>
      {g && <>
        <p className="small no-print" style={{ marginBottom: 8 }}><Link to="/greenhouses">{t('Greenhouses')}</Link> / {g.farm_name}</p>
        <PageHead title={g.name} sub={<span className="row" style={{ gap: 10 }}>
          <StatusBadge status={g.status} />
          {g.archived_at && <span className="badge plain">{t('Archived')}</span>}
          <span>{[g.crop_name ? `${t(g.crop_name)}${g.growth_stage ? ` (${t(g.growth_stage)})` : ''}` : null,
            g.length_m && g.width_m ? `${num(g.length_m, 1)} × ${num(g.width_m, 1)} m` : null, g.location].filter(Boolean).join(', ')}</span>
        </span>}>
          {can('greenhouses.manage') && <>
            <button className="btn" onClick={() => setEdit(true)}><Pencil size={18} />{t('Edit')}</button>
            <button className="btn ghost" disabled={act.busy} onClick={toggleArchive}>{g.archived_at ? <ArchiveRestore size={18} /> : <Archive size={18} />}{g.archived_at ? t('Restore') : t('Archive')}</button>
          </>}
        </PageHead>

        {detail.data.alerts.length > 0 && (
          <div className="panel" style={{ marginBottom: 18 }}>
            {detail.data.alerts.map((a: any) => (
              <Link key={a.id} to={`/alerts/${a.id}`} className="list-item">
                <SeverityIcon severity={a.severity} />
                <div className="grow"><div style={{ fontWeight: 550 }}>{alertTitle({ ...a, greenhouse_name: g.name })}</div><div className="muted small">{ago(a.opened_at)}</div></div>
                <StatusBadge status={a.status} />
              </Link>
            ))}
          </div>
        )}

        <Tabs value={tab} onChange={setTab} items={[{ id: 'conditions', label: t('Conditions') }, { id: 'limits', label: t('Limits') }, { id: 'sensors', label: t('Sensor nodes') }]} />

        {tab === 'conditions' && (readings.length === 0 ? (
          <Panel><Empty title={t('No sensors installed')} action={can('devices.manage') && <Link className="btn primary" to="/devices">{t('Register a sensor node')}</Link>}>
            {t('Readings appear here as soon as a sensor node assigned to this greenhouse sends data.')}</Empty></Panel>
        ) : (
          <div className="stack">
            <div className="readings">
              {readings.map((r) => {
                const m = metrics[r.metric];
                const tone = levelTone(r.level);
                const stale = r.quality === 'late';
                return (
                  <button type="button" key={r.sensorId} className={`reading ${tone === 'good' ? '' : tone}`} onClick={() => setMetric(r.metric)}
                    style={{ textAlign: 'start', cursor: 'pointer', outlineOffset: 2, boxShadow: r.metric === chartMetric ? '0 0 0 2px var(--brand)' : undefined }} aria-pressed={r.metric === chartMetric}>
                    <div className="reading-top">
                      <span className="reading-name">{metricName(r.metric)}{r.derived ? ` (${t('calculated')})` : ''}</span>
                      {tone !== 'good' && <span className={`badge ${tone}`}>{t(LEVEL_LABEL[r.level])}</span>}
                    </div>
                    <div className="reading-value num">{num(r.value, m?.decimals ?? 1)}<small>{m?.unit}</small></div>
                    <RangeBar value={r.value} limits={r.limits} ticks={!!r.limits} />
                    <div className="reading-meta">
                      <span title={dateTime(r.at)}>{r.at ? ago(r.at) : t('No data yet')}{stale ? `, ${t('delayed data')}` : ''}</span>
                      <span>{r.limits ? '' : t('No limits set')}</span>
                    </div>
                    <div className="reading-meta"><span>{r.name}</span></div>
                  </button>
                );
              })}
            </div>
            {chartMetric && (
              <Panel title={metricName(chartMetric)} actions={<Segmented label={t('Period')} value={range} onChange={setRange} items={RANGES.map((r) => ({ id: r.id, label: t(r.id) }))} />}>
                <Loadable loading={series.loading} error={series.error}>
                  {series.data && <LineChart unit={metrics[chartMetric]?.unit ?? ''} decimals={metrics[chartMetric]?.decimals} limits={chartLimits}
                    series={series.data.series.map((s: any, i: number) => ({ id: s.sensorId, label: s.sensorName, color: `var(--s${(i % 6) + 1})`, points: s.points }))} />}
                </Loadable>
              </Panel>
            )}
          </div>
        ))}

        {tab === 'limits' && (
          <Panel flush title={t('Limits for this greenhouse')} actions={can('thresholds.manage') && <button className="btn primary sm" onClick={() => setThModal({})}><Plus size={16} />{t('Add limits')}</button>}>
            <div className="panel-body" style={{ paddingTop: 0 }}>
              <div className="notice">{t('Set limits that suit your own crop, variety and equipment. Example values in this demonstration are not agronomic advice.')}</div>
            </div>
            <Loadable loading={thresholds.loading} error={thresholds.error}>
              {thresholds.data?.thresholds.length === 0 ? <Empty title={t('No limits yet')}>{t('Without limits, readings are recorded but no alert is raised.')}</Empty> : (
                <div className="table-wrap"><table className="table">
                  <thead><tr><th>{t('Measurement')}</th><th>{t('Applies')}</th><th className="n">{t('Acceptable range')}</th><th className="n">{t('Critical below / above')}</th><th>{t('Alert timing')}</th><th>{t('Status')}</th><th /></tr></thead>
                  <tbody>{thresholds.data?.thresholds.map((th) => {
                    const d = metrics[th.metric_key]?.decimals ?? 1;
                    return (
                      <tr key={th.id}>
                        <td style={{ fontWeight: 550 }}>{metricName(th.metric_key)}</td>
                        <td>{t(th.profile === 'all' ? 'Day and night' : th.profile === 'day' ? 'Day only' : 'Night only')}{th.growth_stage ? `, ${t(th.growth_stage)}` : ''}</td>
                        <td className="n num">{num(th.warn_min, d)} – {num(th.warn_max, d)} {th.unit}</td>
                        <td className="n num">{num(th.crit_min, d)} / {num(th.crit_max, d)}</td>
                        <td className="small">{th.delay_seconds ? t('after {n} min', { n: num(th.delay_seconds / 60, 0) }) : t('immediately')}
                          {th.reminder_minutes ? `, ${t('reminder every {n} min', { n: th.reminder_minutes })}` : ''}</td>
                        <td>{th.enabled ? <span className="badge good">{t('Active')}</span> : <span className="badge plain">{t('Off')}</span>}</td>
                        <td className="n">{can('thresholds.manage') && <span className="row" style={{ justifyContent: 'flex-end', flexWrap: 'nowrap' }}>
                          <button className="btn ghost icon" aria-label={t('Edit')} onClick={() => setThModal(th)}><Pencil size={18} /></button>
                          <button className="btn ghost icon" aria-label={t('Delete')} onClick={() => removeThreshold(th)}><Trash2 size={18} /></button></span>}</td>
                      </tr>
                    );
                  })}</tbody>
                </table></div>
              )}
            </Loadable>
          </Panel>
        )}

        {tab === 'sensors' && (
          <Panel flush title={t('Sensor nodes in this greenhouse')} actions={can('devices.manage') && <Link className="btn sm" to="/devices">{t('Manage sensor nodes')}</Link>}>
            {detail.data.devices.length === 0 ? <Empty title={t('No sensor node assigned')} /> : detail.data.devices.map((d: any) => (
              <Link key={d.id} to={`/devices?open=${d.id}`} className="list-item">
                <div className="grow">
                  <div style={{ fontWeight: 600 }}>{d.name}</div>
                  <div className="muted small num">{d.device_uid}{d.model ? `, ${d.model}` : ''}</div>
                  <div className="row muted small" style={{ marginTop: 4, gap: 14 }}>
                    <span>{t('Last seen {when}', { when: ago(d.last_seen_at) })}</span>
                    {d.last_battery_pct != null && <span className="row" style={{ gap: 4 }}>{d.last_battery_pct <= 20 ? <BatteryLow size={16} /> : <BatteryMedium size={16} />}<span className="num">{num(d.last_battery_pct, 0)} %</span></span>}
                    {d.last_rssi_dbm != null && <span className="row" style={{ gap: 4 }}><Signal size={16} /><span className="num">{num(d.last_rssi_dbm, 0)} dBm</span></span>}
                  </div>
                </div>
                <StatusBadge status={d.is_online ? 'online' : 'offline'} />
              </Link>
            ))}
          </Panel>
        )}

        {edit && <GreenhouseForm greenhouse={g} farms={farms.data?.farms ?? []} onClose={() => setEdit(false)} onSaved={detail.reload} />}
        {thModal && <ThresholdForm greenhouseId={id!} threshold={thModal.id ? thModal : undefined} stages={g.crop_stages ?? []} onClose={() => setThModal(null)} onSaved={() => { thresholds.reload(); detail.reload(); }} />}
      </>}
    </Loadable>
  );
}
