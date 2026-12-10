import { useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { api, useFetch, useI18n, useLiveRefresh, useMetricName, useSession } from '../lib';
import { Empty, Field, FormError, Loadable, PageHead, Panel, Segmented, SeverityIcon, StatusBadge, useAction } from '../ui';
import { ACTIVITY, useAlertTitle } from './Dashboard';
import { CHANNEL_LABEL } from './GreenhouseDetail';

const KIND: Record<string, string> = { alert: 'Alert', reminder: 'Reminder', escalation: 'Escalation', recovery: 'Back to normal' };
const DELIVERY: Record<string, { label: string; tone: string }> = {
  sent: { label: 'Delivered', tone: 'good' }, simulated: { label: 'Simulated, not really sent', tone: 'warn' }, pending: { label: 'Waiting to be sent', tone: 'plain' },
  failed: { label: 'Failed', tone: 'crit' }, suppressed: { label: 'Held back to avoid flooding', tone: 'plain' },
};

export function Alerts() {
  const { t, num, ago } = useI18n();
  const alertTitle = useAlertTitle();
  const [status, setStatus] = useState<'active' | 'resolved' | 'all'>('active');
  const [severity, setSeverity] = useState<'any' | 'critical' | 'warning'>('any');
  const [page, setPage] = useState(0);
  const size = 25;
  const q = `/alerts?status=${status}${severity !== 'any' ? `&severity=${severity}` : ''}&limit=${size}&offset=${page * size}`;
  const alerts = useFetch<{ total: number; alerts: any[] }>(q);
  useLiveRefresh(['alert'], alerts.reload, 2000);
  const total = alerts.data?.total ?? 0;
  return (
    <>
      <PageHead title={t('Alerts')} sub={t('Conditions outside their limits and sensor problems, with their full history.')}>
        <Segmented label={t('Status')} value={status} onChange={(v) => { setStatus(v); setPage(0); }} items={[{ id: 'active', label: t('Active') }, { id: 'resolved', label: t('Resolved') }, { id: 'all', label: t('All') }]} />
        <Segmented label={t('Severity')} value={severity} onChange={(v) => { setSeverity(v); setPage(0); }} items={[{ id: 'any', label: t('Any severity') }, { id: 'critical', label: t('Critical') }, { id: 'warning', label: t('Warning') }]} />
      </PageHead>
      <Loadable loading={alerts.loading} error={alerts.error}>
        <Panel flush>
          {alerts.data?.alerts.length === 0 ? <Empty title={status === 'active' ? t('No active alerts') : t('No alerts found')}>{status === 'active' ? t('Every monitored condition is inside its limits.') : undefined}</Empty> : alerts.data?.alerts.map((a) => (
            <Link key={a.id} to={`/alerts/${a.id}`} className="list-item">
              <SeverityIcon severity={a.severity} resolved={a.status === 'resolved'} />
              <div className="grow">
                <div style={{ fontWeight: 600 }}>{alertTitle(a)}</div>
                <div className="muted small">
                  {[a.farm_name, a.last_value != null ? `${num(a.last_value, a.decimals ?? 1)} ${a.unit ?? ''}${a.limit_value != null ? ` (${t('limit')} ${num(a.limit_value, a.decimals ?? 1)})` : ''}` : null,
                    t('raised {when}', { when: ago(a.opened_at) }), a.escalated_at ? t('escalated') : null].filter(Boolean).join(', ')}
                </div>
              </div>
              <StatusBadge status={a.status} />
            </Link>
          ))}
        </Panel>
        {total > size && (
          <div className="row no-print" style={{ justifyContent: 'space-between', marginTop: 12 }}>
            <span className="muted small">{t('{from} to {to} of {total}', { from: page * size + 1, to: Math.min(total, (page + 1) * size), total })}</span>
            <span className="row"><button className="btn sm" disabled={page === 0} onClick={() => setPage(page - 1)}>{t('Previous')}</button>
              <button className="btn sm" disabled={(page + 1) * size >= total} onClick={() => setPage(page + 1)}>{t('Next')}</button></span>
          </div>
        )}
      </Loadable>
    </>
  );
}

export function AlertDetail() {
  const { id } = useParams();
  const { t, num, dateTime, ago } = useI18n();
  const { can } = useSession();
  const alertTitle = useAlertTitle();
  const metricName = useMetricName();
  const detail = useFetch<any>(`/alerts/${id}`);
  useLiveRefresh(['alert', 'notification'], detail.reload, 2000);
  const act = useAction();
  const [note, setNote] = useState('');
  const a = detail.data?.alert;
  const d = a?.decimals ?? 1;
  const doIt = async (action: 'acknowledge' | 'resolve') => {
    const ok = await act.run(() => api(`/alerts/${id}/${action}`, { body: { note: note || null } }), action === 'acknowledge' ? t('Alert acknowledged') : t('Alert resolved'));
    if (ok) { setNote(''); detail.reload(); }
  };
  const fig = (label: string, v: number | null) => v == null ? null : <div><dt>{label}</dt><dd className="num">{num(v, d)} <small>{a.unit}</small></dd></div>;
  return (
    <Loadable loading={detail.loading} error={detail.error}>
      {a && <>
        <p className="small no-print" style={{ marginBottom: 8 }}><Link to="/alerts">{t('Alerts')}</Link></p>
        <PageHead title={alertTitle(a)} sub={<span className="row" style={{ gap: 10 }}>
          <StatusBadge status={a.status} />
          <span className={`badge ${a.severity === 'critical' ? 'crit' : 'warn'}`}>{t(a.severity === 'critical' ? 'Critical' : 'Warning')}</span>
          <span>{[a.farm_name, a.greenhouse_id ? null : t('Sensor node not installed')].filter(Boolean).join(', ')}</span>
          {a.greenhouse_id && <Link to={`/greenhouses/${a.greenhouse_id}`}>{a.greenhouse_name}</Link>}
        </span>} />
        <div className="grid-2">
          <div className="stack">
            <dl className="summary">
              {fig(t('When raised'), a.trigger_value)}{fig(t('Limit'), a.limit_value)}{fig(a.kind === 'threshold_low' || a.kind === 'low_battery' ? t('Lowest') : t('Highest'), a.peak_value)}{fig(t('Latest'), a.last_value)}
              <div><dt>{t('Raised')}</dt><dd style={{ fontSize: '1rem' }}>{dateTime(a.opened_at)}</dd></div>
              {a.resolved_at && <div><dt>{t('Resolved')}</dt><dd style={{ fontSize: '1rem' }}>{dateTime(a.resolved_at)}</dd></div>}
            </dl>
            {a.status !== 'resolved' && (can('alerts.acknowledge') || can('alerts.resolve')) && (
              <Panel title={t('Respond')}>
                <div className="stack">
                  <FormError message={act.formError} />
                  <Field label={t('Note (optional)')} hint={t('What you found or did. It is kept in the history.')}><textarea className="input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={500} /></Field>
                  <div className="row">
                    {a.status === 'open' && can('alerts.acknowledge') && <button className="btn primary" disabled={act.busy} onClick={() => doIt('acknowledge')}>{t('Acknowledge')}</button>}
                    {can('alerts.resolve') && <button className="btn" disabled={act.busy} onClick={() => doIt('resolve')}>{t('Mark as resolved')}</button>}
                  </div>
                  <p className="muted small">{t('Acknowledging stops reminders and escalation. The alert closes by itself when the reading returns inside its limits.')}</p>
                </div>
              </Panel>
            )}
            <Panel title={t('History')}>
              <ul className="timeline">
                {detail.data.events.map((e: any) => (
                  <li key={e.id}>
                    <div style={{ fontWeight: 550 }}>{t(ACTIVITY[e.type] ?? e.type)}{e.user_name ? `, ${e.user_name}` : ''}</div>
                    {e.type === 'severity_changed' && <div className="small">{t(e.data.from === 'warning' ? 'Warning' : 'Critical')} → {t(e.data.to === 'critical' ? 'Critical' : 'Warning')}</div>}
                    {e.data?.note && <div className="small">“{e.data.note}”</div>}
                    <div className="muted small">{dateTime(e.occurred_at)}</div>
                  </li>
                ))}
              </ul>
            </Panel>
          </div>
          <div className="stack">
            <Panel title={t('Details')}>
              <dl className="stack" style={{ gap: 10, margin: 0 }}>
                {a.metric_key && <div><dt className="muted small">{t('Measurement')}</dt><dd style={{ margin: 0 }}>{metricName(a.metric_key)}</dd></div>}
                {a.device_name && <div><dt className="muted small">{t('Sensor node')}</dt><dd style={{ margin: 0 }}>{a.device_name}</dd></div>}
                {a.sensor_name && <div><dt className="muted small">{t('Sensor')}</dt><dd style={{ margin: 0 }}>{a.sensor_name}</dd></div>}
                {a.first_abnormal_at && <div><dt className="muted small">{t('Abnormal since')}</dt><dd style={{ margin: 0 }}>{dateTime(a.first_abnormal_at)}</dd></div>}
                {a.acknowledged_at && <div><dt className="muted small">{t('Acknowledged')}</dt><dd style={{ margin: 0 }}>{dateTime(a.acknowledged_at)}{a.acknowledged_by_name ? `, ${a.acknowledged_by_name}` : ''}</dd></div>}
                {a.resolved_at && <div><dt className="muted small">{t('How it ended')}</dt><dd style={{ margin: 0 }}>{a.resolution === 'auto' ? t('The reading returned to normal') : t('Closed by {name}', { name: a.resolved_by_name ?? '' })}</dd></div>}
                <div><dt className="muted small">{t('Reminders sent')}</dt><dd style={{ margin: 0 }} className="num">{a.reminder_count}{a.escalated_at ? `, ${t('escalated')} ${ago(a.escalated_at)}` : ''}</dd></div>
              </dl>
            </Panel>
            <Panel title={t('Notifications sent')} flush>
              {detail.data.deliveries.length === 0 ? <Empty title={t('No notification was sent')} /> : detail.data.deliveries.map((n: any) => (
                <div key={n.id} className="list-item">
                  <div className="grow">
                    <div>{t(CHANNEL_LABEL[n.channel])}, {t(KIND[n.kind] ?? n.kind)}</div>
                    <div className="muted small">{n.user_name}, {dateTime(n.created_at)}{n.attempts > 1 ? `, ${t('{n} attempts', { n: n.attempts })}` : ''}</div>
                    {n.last_error && <div className="error-text">{n.last_error}</div>}
                  </div>
                  <span className={`badge ${DELIVERY[n.status]?.tone ?? 'plain'}`}>{t(DELIVERY[n.status]?.label ?? n.status)}</span>
                </div>
              ))}
            </Panel>
          </div>
        </div>
      </>}
    </Loadable>
  );
}
export { DELIVERY, KIND };
