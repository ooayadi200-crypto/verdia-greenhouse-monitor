import { useEffect, useMemo, useState } from 'react';
import { Download, Printer } from 'lucide-react';
import { SERIES_COLORS, useFetch, useI18n, useMetricName, useMetrics, useSession } from '../lib';
import { Empty, Field, Loadable, PageHead, Panel, Segmented } from '../ui';
import { AlertBars, LineChart } from '../charts';

const PRESETS = [{ id: '24h', days: 1 }, { id: '7d', days: 7 }, { id: '30d', days: 30 }, { id: '90d', days: 90 }] as const;
const day = (d: Date) => d.toISOString().slice(0, 10);

export function Reports() {
  const { t, num, dateTime } = useI18n();
  const { can, me } = useSession();
  const metrics = useMetrics();
  const metricName = useMetricName();
  const ghs = useFetch<{ greenhouses: any[] }>('/greenhouses');
  const [selected, setSelected] = useState<string[]>([]);
  const [metric, setMetric] = useState('air_temperature');
  const [preset, setPreset] = useState<string>('7d');
  const [from, setFrom] = useState(day(new Date(Date.now() - 7 * 86400_000)));
  const [to, setTo] = useState(day(new Date()));
  const [period, setPeriod] = useState<'day' | 'week' | 'month'>('day');

  const all = ghs.data?.greenhouses ?? [];
  useEffect(() => { if (all.length && selected.length === 0) setSelected(all.slice(0, 3).map((g) => g.id)); }, [all.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const available = useMemo(() => {
    const present = new Set<string>();
    for (const g of all) if (selected.includes(g.id)) for (const r of g.readings) present.add(r.metric);
    return Object.values(metrics).filter((m) => present.has(m.key));
  }, [all, selected, metrics]);
  const activeMetric = available.some((m) => m.key === metric) ? metric : available[0]?.key;

  const range = useMemo(() => {
    const p = PRESETS.find((x) => x.id === preset);
    if (p) { const end = new Date(Math.ceil(Date.now() / 300000) * 300000); return { from: new Date(end.getTime() - p.days * 86400_000).toISOString(), to: end.toISOString() }; }
    return { from: new Date(`${from}T00:00:00`).toISOString(), to: new Date(new Date(`${to}T00:00:00`).getTime() + 86400_000).toISOString() };
  }, [preset, from, to]);
  const valid = selected.length > 0 && !!activeMetric && range.from < range.to;
  const query = valid ? `metric=${activeMetric}&greenhouseIds=${selected.join(',')}&from=${range.from}&to=${range.to}` : null;
  const series = useFetch<any>(query && `/measurements/series?${query}`);
  const report = useFetch<any>(query && `/reports/summary?${query}&period=${period}`);
  const m = activeMetric ? metrics[activeMetric] : undefined;
  const hours = (s: number | null) => (s == null ? '–' : num(s / 3600, 1));

  return (
    <>
      <PageHead title={t('Reports')} sub={t('How conditions behaved over time, how long they spent outside their limits, and how reliable the sensors were.')}>
        {can('reports.export') && query && <>
          <a className="btn" href={`/api/v1/reports/export?format=csv&${query}`} download><Download size={18} />CSV</a>
          <a className="btn" href={`/api/v1/reports/export?format=xlsx&${query}&period=${period}`} download><Download size={18} />Excel</a>
        </>}
        <button className="btn" onClick={() => window.print()}><Printer size={18} />{t('Print')}</button>
      </PageHead>

      <Panel>
        <div className="stack no-print">
          <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
            <legend style={{ fontWeight: 550, fontSize: '0.875rem', marginBottom: 4 }}>{t('Greenhouses to compare')}</legend>
            <div className="row" style={{ gap: '0 18px' }}>
              {all.map((g) => (
                <label className="check" key={g.id}><input type="checkbox" checked={selected.includes(g.id)} disabled={!selected.includes(g.id) && selected.length >= 6}
                  onChange={(e) => setSelected(e.target.checked ? [...selected, g.id] : selected.filter((x) => x !== g.id))} />{g.name}</label>
              ))}
            </div>
          </fieldset>
          <div className="form-grid">
            <Field label={t('Measurement')}><select className="input" value={activeMetric ?? ''} onChange={(e) => setMetric(e.target.value)}>
              {available.map((x) => <option key={x.key} value={x.key}>{metricName(x.key)}</option>)}</select></Field>
            <Field label={t('Period')}><select className="input" value={preset} onChange={(e) => setPreset(e.target.value)}>
              {PRESETS.map((p) => <option key={p.id} value={p.id}>{t(p.id)}</option>)}<option value="custom">{t('Choose dates')}</option></select></Field>
            {preset === 'custom' && <>
              <Field label={t('From')}><input className="input" type="date" value={from} max={to} onChange={(e) => setFrom(e.target.value)} /></Field>
              <Field label={t('To')}><input className="input" type="date" value={to} min={from} onChange={(e) => setTo(e.target.value)} /></Field>
            </>}
          </div>
        </div>
        <p className="small muted" style={{ marginTop: 12 }}>
          {me?.organization.name}, {activeMetric ? metricName(activeMetric) : ''}, {dateTime(range.from)} – {dateTime(range.to)}
        </p>
      </Panel>

      {!valid ? <Panel><Empty title={t('Choose at least one greenhouse')} /></Panel> : (
        <div className="stack" style={{ marginTop: 18 }}>
          <Panel title={`${metricName(activeMetric)} (${m?.unit ?? ''})`}>
            <Loadable loading={series.loading} error={series.error}>
              {series.data && <LineChart unit={m?.unit ?? ''} decimals={m?.decimals} showBand={series.data.series.length === 1} height={300}
                series={series.data.series.map((s: any, i: number) => ({ id: s.sensorId, label: series.data.series.filter((x: any) => x.greenhouseId === s.greenhouseId).length > 1 ? `${s.greenhouseName}, ${s.sensorName}` : s.greenhouseName, color: SERIES_COLORS[i % 6], points: s.points }))} />}
            </Loadable>
          </Panel>

          <Loadable loading={report.loading} error={report.error}>
            {report.data && <>
              <Panel title={t('Summary by sensor')} flush>
                <div className="table-wrap"><table className="table">
                  <thead><tr><th>{t('Greenhouse')}</th><th className="n">{t('Minimum')}</th><th className="n">{t('Average')}</th><th className="n">{t('Maximum')}</th>
                    <th className="n">{t('Outside limits')}</th><th className="n">{t('Hours outside')}</th><th className="n">{t('Hours critical')}</th><th className="n">{t('Data received')}</th><th className="n">{t('Readings')}</th></tr></thead>
                  <tbody>{report.data.statistics.map((s: any) => (
                    <tr key={s.sensorId}>
                      <td><span style={{ fontWeight: 550 }}>{s.greenhouseName}</span><div className="muted small">{s.sensorName}</div></td>
                      <td className="n num">{num(s.min, s.decimals)}</td><td className="n num">{num(s.avg, s.decimals)}</td><td className="n num">{num(s.max, s.decimals)}</td>
                      <td className="n num" style={s.outsidePct > 5 ? { color: 'var(--crit)', fontWeight: 650 } : undefined}>{s.outsidePct == null ? '–' : `${num(s.outsidePct, 1)} %`}</td>
                      <td className="n num">{hours(s.outsideSeconds)}</td><td className="n num">{hours(s.criticalSeconds)}</td>
                      <td className="n num">{s.availabilityPct == null ? '–' : `${num(s.availabilityPct, 0)} %`}</td><td className="n num">{num(s.count, 0)}</td>
                    </tr>
                  ))}</tbody></table></div>
                <div className="panel-body muted small">{t('“Outside limits” uses the limits currently configured, including day and night profiles. It is not available for periods longer than 92 days or when no limits are set.')}</div>
              </Panel>

              <Panel title={t('Summary by period')} flush actions={<Segmented label={t('Group by')} value={period} onChange={setPeriod} items={[{ id: 'day', label: t('Daily') }, { id: 'week', label: t('Weekly') }, { id: 'month', label: t('Monthly') }]} />}>
                <div className="table-wrap" style={{ maxHeight: 380, overflowY: 'auto' }}><table className="table">
                  <thead><tr><th>{t('Period starting')}</th><th>{t('Greenhouse')}</th><th className="n">{t('Minimum')}</th><th className="n">{t('Average')}</th><th className="n">{t('Maximum')}</th><th className="n">{t('Readings')}</th></tr></thead>
                  <tbody>{report.data.periods.flatMap((p: any) => p.rows.map((r: any) => (
                    <tr key={p.sensorId + r.period}><td className="num">{r.period}</td><td>{p.greenhouseName}<div className="muted small">{p.sensorName}</div></td>
                      <td className="n num">{num(r.min, p.decimals)}</td><td className="n num">{num(r.avg, p.decimals)}</td><td className="n num">{num(r.max, p.decimals)}</td><td className="n num">{num(r.count, 0)}</td></tr>
                  )))}</tbody></table></div>
              </Panel>

              <div className="grid-2">
                <Panel title={t('Alerts per day')}><AlertBars data={report.data.alerts.byDay} /></Panel>
                <Panel title={t('Alert summary')}>
                  <dl className="summary" style={{ border: 0, borderRadius: 0 }}>
                    <div><dt>{t('Alerts raised')}</dt><dd className="num">{report.data.alerts.totals.total}</dd></div>
                    <div><dt>{t('Critical')}</dt><dd className="num">{report.data.alerts.totals.critical}</dd></div>
                    <div><dt>{t('Time to acknowledge')}</dt><dd className="num">{report.data.alerts.totals.avg_ack_minutes == null ? '–' : num(report.data.alerts.totals.avg_ack_minutes, 0)} <small>min</small></dd></div>
                    <div><dt>{t('Time to resolve')}</dt><dd className="num">{report.data.alerts.totals.avg_resolve_minutes == null ? '–' : num(report.data.alerts.totals.avg_resolve_minutes, 0)} <small>min</small></dd></div>
                  </dl>
                  {report.data.alerts.byGreenhouse.length > 0 && <table className="table" style={{ marginTop: 8 }}>
                    <thead><tr><th>{t('Greenhouse')}</th><th className="n">{t('Alerts')}</th><th className="n">{t('Critical')}</th></tr></thead>
                    <tbody>{report.data.alerts.byGreenhouse.map((g: any) => <tr key={g.greenhouse_id ?? 'none'}><td>{g.greenhouse_name ?? '–'}</td><td className="n num">{g.count}</td><td className="n num">{g.critical}</td></tr>)}</tbody>
                  </table>}
                </Panel>
              </div>
            </>}
          </Loadable>
        </div>
      )}
    </>
  );
}
