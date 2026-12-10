import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { levelTone, SERIES_COLORS, useFetch, useI18n, useLiveRefresh, useLiveStatus, useMetricName, useMetrics, useSession } from '../lib';
import { Empty, Loadable, PageHead, Panel, RangeBar, SeverityIcon, StatusBadge } from '../ui';
import { LineChart } from '../charts';

const ORDER: Record<string, number> = { critical: 0, warning: 1, offline: 2, no_data: 3, normal: 4 };
// The readings a grower checks first; the row shows whichever of these the greenhouse actually has.
const PRIORITY = ['air_temperature', 'humidity', 'soil_moisture', 'vpd', 'co2', 'ec', 'ph', 'water_level', 'light'];

export function useAlertTitle() {
  const { t } = useI18n();
  const metricName = useMetricName();
  return (a: { kind: string; metric_key?: string | null; device_name?: string | null; greenhouse_name?: string | null }) => {
    const where = a.greenhouse_name ?? a.device_name ?? '';
    switch (a.kind) {
      case 'threshold_high': return t('{metric} too high in {place}', { metric: metricName(a.metric_key), place: where });
      case 'threshold_low': return t('{metric} too low in {place}', { metric: metricName(a.metric_key), place: where });
      case 'device_offline': return t('Sensor node {device} is offline', { device: a.device_name ?? '' });
      case 'low_battery': return t('Low battery on {device}', { device: a.device_name ?? '' });
      case 'missing_data': return t('No data from the {metric} sensor on {device}', { metric: metricName(a.metric_key), device: a.device_name ?? '' });
      case 'invalid_data': return t('Invalid {metric} readings from {device}', { metric: metricName(a.metric_key), device: a.device_name ?? '' });
      default: return a.kind;
    }
  };
}

export function Dashboard() {
  const { t, num, ago, dateTime } = useI18n();
  const { can } = useSession();
  const live = useLiveStatus();
  const metrics = useMetrics();
  const metricName = useMetricName();
  const alertTitle = useAlertTitle();
  const dash = useFetch<any>('/dashboard');
  const alerts = useFetch<any>('/alerts?status=active&limit=6');
  useLiveRefresh(['measurement', 'alert', 'device'], () => { dash.reload(); alerts.reload(); });

  const d = dash.data;
  const greenhouses: any[] = useMemo(() => [...(d?.greenhouses ?? [])].sort((a, b) => ORDER[a.status] - ORDER[b.status] || a.name.localeCompare(b.name)), [d]);
  const available = useMemo(() => {
    const set = new Set<string>();
    for (const g of greenhouses) for (const r of g.readings) set.add(r.metric);
    return PRIORITY.filter((m) => set.has(m));
  }, [greenhouses]);
  const [metric, setMetric] = useState('air_temperature');
  const trendMetric = available.includes(metric) ? metric : available[0];
  const ids = greenhouses.filter((g) => g.readings.some((r: any) => r.metric === trendMetric)).slice(0, 6).map((g) => g.id);
  const trend = useFetch<any>(trendMetric && ids.length ? `/measurements/series?metric=${trendMetric}&greenhouseIds=${ids.join(',')}` : null);
  useLiveRefresh(['measurement'], trend.reload, 30_000);

  const tot = d?.totals;
  const headline = !tot ? '' : tot.greenhouses === 0 ? t('Welcome. Add your first farm to start monitoring.')
    : tot.greenhousesAbnormal === 0 ? t('All {n} greenhouses are within their limits.', { n: tot.greenhouses })
    : tot.greenhousesAbnormal === 1 ? t('1 greenhouse needs attention.')
    : t('{n} greenhouses need attention.', { n: tot.greenhousesAbnormal });

  return (
    <Loadable loading={dash.loading} error={dash.error}>
      {d && <>
        <PageHead title={headline} sub={<span className="row" style={{ gap: 8 }}>
          <span className={`live-dot${live ? ' on' : ''}`} />
          {d.lastSyncAt ? t('Last data received {when}', { when: ago(d.lastSyncAt) }) : t('No data received yet')}
          <span className="muted small" title={dateTime(d.lastSyncAt)}>({d.lastSyncAt ? dateTime(d.lastSyncAt) : '–'})</span>
        </span>} />

        <dl className="summary" style={{ marginBottom: 20 }}>
          <div><dt>{t('Farms')}</dt><dd className="num">{tot.farms}</dd></div>
          <div><dt>{t('Greenhouses')}</dt><dd className="num">{tot.greenhouses}</dd></div>
          <div><dt>{t('Within limits')}</dt><dd className="num">{tot.greenhousesNormal}</dd></div>
          <div><dt>{t('Abnormal conditions')}</dt><dd className="num" style={tot.greenhousesAbnormal ? { color: 'var(--crit)' } : undefined}>{tot.greenhousesAbnormal}</dd></div>
          <div><dt>{t('Critical alerts')}</dt><dd className="num" style={tot.criticalAlerts ? { color: 'var(--crit)' } : undefined}>{tot.criticalAlerts} <small>{t('warnings: {n}', { n: tot.warningAlerts })}</small></dd></div>
          <div><dt>{t('Sensors connected')}</dt><dd className="num">{tot.sensorsConnected} <small>{t('disconnected: {n}', { n: tot.sensorsDisconnected })}</small></dd></div>
        </dl>

        {greenhouses.length === 0 ? (
          <Panel><Empty title={t('No greenhouses yet')} action={can('farms.manage') && <Link className="btn primary" to="/greenhouses">{t('Add a farm')}</Link>}>
            {t('Create a farm, add its greenhouses, then register a sensor node to see live readings here.')}</Empty></Panel>
        ) : (
          <div className="grid-2">
            <div className="stack">
              <Panel title={t('Greenhouses')} flush actions={<Link className="btn ghost sm" to="/greenhouses">{t('View all')}</Link>}>
                <div>
                  {greenhouses.map((g) => {
                    const picks = PRIORITY.map((m) => g.readings.find((r: any) => r.metric === m)).filter(Boolean).slice(0, 4);
                    return (
                      <Link key={g.id} to={`/greenhouses/${g.id}`} className="gh-row">
                        <div>
                          <div style={{ fontWeight: 600 }}>{g.name}</div>
                          <div className="muted small">{g.farm_name}{g.crop_name ? `, ${t(g.crop_name)}` : ''}</div>
                          <div style={{ marginTop: 8 }}><StatusBadge status={g.status} /></div>
                        </div>
                        <div className="mini">
                          {picks.length === 0 && <span className="muted small">{t('No sensors installed')}</span>}
                          {picks.map((r: any) => (
                            <div className="mini-item" key={r.sensorId}>
                              <div className="lbl">{metricName(r.metric)}</div>
                              <div className="val num" style={levelTone(r.level) !== 'good' ? { color: `var(--${levelTone(r.level)})` } : undefined}>
                                {num(r.value, metrics[r.metric]?.decimals ?? 1)} <small>{metrics[r.metric]?.unit}</small>
                              </div>
                              <RangeBar value={r.value} limits={r.limits ?? null} />
                            </div>
                          ))}
                        </div>
                      </Link>
                    );
                  })}
                </div>
              </Panel>
              {trendMetric && (
                <Panel title={t('Last 24 hours')} actions={
                  <label className="row"><span className="sr-only">{t('Measurement')}</span>
                    <select className="input" style={{ width: 'auto', minHeight: 36, padding: '4px 10px' }} value={trendMetric} onChange={(e) => setMetric(e.target.value)}>
                      {available.map((m) => <option key={m} value={m}>{metricName(m)}</option>)}
                    </select></label>}>
                  <Loadable loading={trend.loading} error={trend.error}>
                    {trend.data && <LineChart unit={metrics[trendMetric]?.unit ?? ''} decimals={metrics[trendMetric]?.decimals}
                      series={trend.data.series.map((s: any, i: number) => ({ id: s.sensorId, label: s.greenhouseName, color: SERIES_COLORS[i % 6], points: s.points }))} />}
                  </Loadable>
                </Panel>
              )}
            </div>
            <div className="stack">
              <Panel title={t('Active alerts')} flush actions={<Link className="btn ghost sm" to="/alerts">{t('View all')}</Link>}>
                {alerts.data?.alerts.length ? alerts.data.alerts.map((a: any) => (
                  <Link key={a.id} to={`/alerts/${a.id}`} className="list-item">
                    <SeverityIcon severity={a.severity} />
                    <div className="grow">
                      <div style={{ fontWeight: 550 }}>{alertTitle(a)}</div>
                      <div className="muted small">{ago(a.opened_at)}{a.status === 'acknowledged' ? `, ${t('acknowledged')}` : ''}</div>
                    </div>
                  </Link>
                )) : <Empty title={t('No active alerts')}>{t('Every monitored condition is inside its limits.')}</Empty>}
              </Panel>
              <Panel title={t('Recent activity')} flush>
                {d.activity.length ? d.activity.map((e: any) => (
                  <Link key={e.id} to={`/alerts/${e.alert_id}`} className="list-item">
                    <SeverityIcon severity={e.severity} resolved={e.type === 'recovered' || e.type === 'resolved'} />
                    <div className="grow">
                      <div>{t(ACTIVITY[e.type] ?? e.type)}: {alertTitle(e)}</div>
                      <div className="muted small">{ago(e.occurred_at)}{e.user_name ? `, ${e.user_name}` : ''}</div>
                    </div>
                  </Link>
                )) : <Empty title={t('Nothing has happened yet')} />}
              </Panel>
            </div>
          </div>
        )}
      </>}
    </Loadable>
  );
}

export const ACTIVITY: Record<string, string> = {
  opened: 'Alert raised', severity_changed: 'Severity changed', reminder: 'Reminder sent', escalated: 'Escalated',
  acknowledged: 'Acknowledged', resolved: 'Resolved by a user', recovered: 'Back to normal',
};
