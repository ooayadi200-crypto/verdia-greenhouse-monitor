import { useState, type FormEvent } from 'react';
import { Check, Plus } from 'lucide-react';
import { api, useFetch, useI18n, useSession } from '../lib';
import { Empty, Field, FormError, Loadable, Modal, PageHead, Panel, Tabs, useAction } from '../ui';
import { CHANNEL_LABEL } from './GreenhouseDetail';
import { DELIVERY, KIND } from './Alerts';

const ROLE_LABEL: Record<string, string> = { admin: 'Administrator', manager: 'Farm manager', operator: 'Operator', viewer: 'Read-only' };
const RULES: Record<string, { title: string; help: string; params: Array<{ key: string; label: string }> }> = {
  device_offline: { title: 'Sensor node offline', help: 'Raised when a node stops sending data.', params: [{ key: 'missed_intervals', label: 'Missed sending intervals' }, { key: 'min_seconds', label: 'At least (seconds)' }] },
  low_battery: { title: 'Low battery', help: 'Raised from the battery level reported by the node.', params: [{ key: 'warn_pct', label: 'Warning below (%)' }, { key: 'crit_pct', label: 'Critical below (%)' }, { key: 'hysteresis', label: 'Recovery margin (%)' }] },
  missing_data: { title: 'Missing measurements', help: 'Raised when one sensor goes quiet while its node is still connected.', params: [{ key: 'missed_intervals', label: 'Missed sending intervals' }, { key: 'min_seconds', label: 'At least (seconds)' }] },
  invalid_data: { title: 'Invalid sensor data', help: 'Raised when a sensor keeps sending impossible values.', params: [{ key: 'count', label: 'Rejected readings' }, { key: 'window_minutes', label: 'Within (minutes)' }] },
};

function UserForm({ user, farms, onClose, onSaved }: { user?: any; farms: any[]; onClose: () => void; onSaved: () => void }) {
  const { t } = useI18n();
  const { me } = useSession();
  const { busy, run, formError, fieldErrors } = useAction();
  const [f, setF] = useState({ email: user?.email ?? '', fullName: user?.full_name ?? '', role: user?.role ?? 'operator', password: '', isActive: user?.is_active ?? true, farmIds: (user?.farm_ids ?? []) as string[] });
  const self = user?.id === me?.user.id;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body: any = user ? { fullName: f.fullName, role: f.role, isActive: f.isActive, farmIds: f.farmIds, ...(f.password ? { password: f.password } : {}) }
      : { email: f.email, fullName: f.fullName, role: f.role, password: f.password, farmIds: f.farmIds };
    if (self) { delete body.role; delete body.isActive; }
    const ok = await run(() => api(user ? `/users/${user.id}` : '/users', { method: user ? 'PATCH' : 'POST', body }), t('User saved'));
    if (ok) { onSaved(); onClose(); }
  };
  return (
    <Modal title={user ? t('Edit user') : t('Add a user')} onClose={onClose} onSubmit={submit}
      footer={<><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy}>{t('Save user')}</button></>}>
      <FormError message={formError} />
      <div className="form-grid">
        <Field label={t('Full name')} error={fieldErrors.fullName}><input className="input" required value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} /></Field>
        <Field label={t('E-mail address')} error={fieldErrors.email}><input className="input" type="email" required disabled={!!user} value={f.email} onChange={(e) => setF({ ...f, email: e.target.value })} /></Field>
      </div>
      <div className="form-grid">
        <Field label={t('Role')} hint={self ? t('You cannot change your own role.') : undefined}><select className="input" disabled={self} value={f.role} onChange={(e) => setF({ ...f, role: e.target.value })}>
          {Object.keys(ROLE_LABEL).map((r) => <option key={r} value={r}>{t(ROLE_LABEL[r])}</option>)}</select></Field>
        <Field label={user ? t('New password') : t('Initial password')} hint={user ? t('Leave empty to keep the current one. Setting one signs the user out.') : t('At least 10 characters, with letters and digits.')}>
          <input className="input" type="password" autoComplete="new-password" required={!user} value={f.password} onChange={(e) => setF({ ...f, password: e.target.value })} /></Field>
      </div>
      {f.role !== 'admin' && (
        <fieldset style={{ border: 0, padding: 0, margin: 0 }}>
          <legend style={{ fontWeight: 550, fontSize: '0.875rem', marginBottom: 4 }}>{t('Farms this person can access')}</legend>
          <p className="muted small">{t('Administrators see every farm. Everyone else only sees the farms ticked here.')}</p>
          <div className="row" style={{ gap: '0 18px' }}>
            {farms.map((x) => <label className="check" key={x.id}><input type="checkbox" checked={f.farmIds.includes(x.id)}
              onChange={(e) => setF({ ...f, farmIds: e.target.checked ? [...f.farmIds, x.id] : f.farmIds.filter((i) => i !== x.id) })} />{x.name}</label>)}
          </div>
        </fieldset>
      )}
      {user && !self && <label className="check"><input type="checkbox" checked={f.isActive} onChange={(e) => setF({ ...f, isActive: e.target.checked })} />{t('This account can sign in')}</label>}
    </Modal>
  );
}

function RuleCard({ rule, onSaved }: { rule: any; onSaved: () => void }) {
  const { t } = useI18n();
  const { can } = useSession();
  const def = RULES[rule.kind];
  const { busy, run, formError } = useAction();
  const [f, setF] = useState({ enabled: rule.enabled, severity: rule.severity, params: Object.fromEntries(Object.entries(rule.params).map(([k, v]) => [k, String(v)])) as Record<string, string>,
    reminderMinutes: String(rule.reminder_minutes), escalateAfterMinutes: String(rule.escalate_after_minutes), notifyChannels: rule.notify_channels as string[] });
  const editable = can('thresholds.manage');
  const save = async () => {
    const ok = await run(() => api(`/alert-rules/${rule.kind}`, { method: 'PUT', body: {
      enabled: f.enabled, severity: f.severity, params: Object.fromEntries(Object.entries(f.params).map(([k, v]) => [k, Number(v)])),
      reminderMinutes: Number(f.reminderMinutes), escalateAfterMinutes: Number(f.escalateAfterMinutes), notifyChannels: f.notifyChannels } }), t('Rule saved'));
    if (ok) onSaved();
  };
  return (
    <Panel title={t(def.title)} actions={<label className="check"><input type="checkbox" disabled={!editable} checked={f.enabled} onChange={(e) => setF({ ...f, enabled: e.target.checked })} />{t('Active')}</label>}>
      <div className="stack">
        <p className="muted">{t(def.help)}</p>
        <FormError message={formError} />
        <div className="form-grid">
          {def.params.map((p) => <Field key={p.key} label={t(p.label)}><input className="input" inputMode="decimal" disabled={!editable} value={f.params[p.key] ?? ''} onChange={(e) => setF({ ...f, params: { ...f.params, [p.key]: e.target.value } })} /></Field>)}
          {rule.kind !== 'low_battery' && <Field label={t('Severity')}><select className="input" disabled={!editable} value={f.severity} onChange={(e) => setF({ ...f, severity: e.target.value })}>
            <option value="warning">{t('Warning')}</option><option value="critical">{t('Critical')}</option></select></Field>}
          <Field label={t('Remind every (minutes)')}><input className="input" inputMode="numeric" disabled={!editable} value={f.reminderMinutes} onChange={(e) => setF({ ...f, reminderMinutes: e.target.value })} /></Field>
          <Field label={t('Escalate after (minutes)')}><input className="input" inputMode="numeric" disabled={!editable} value={f.escalateAfterMinutes} onChange={(e) => setF({ ...f, escalateAfterMinutes: e.target.value })} /></Field>
        </div>
        <div className="row" style={{ gap: '0 18px' }}>
          {Object.keys(CHANNEL_LABEL).map((c) => <label className="check" key={c}><input type="checkbox" disabled={!editable} checked={f.notifyChannels.includes(c)}
            onChange={(e) => setF({ ...f, notifyChannels: e.target.checked ? [...f.notifyChannels, c] : f.notifyChannels.filter((x) => x !== c) })} />{t(CHANNEL_LABEL[c])}</label>)}
        </div>
        {editable && <div><button className="btn primary" disabled={busy || f.notifyChannels.length === 0} onClick={save}>{t('Save rule')}</button></div>}
      </div>
    </Panel>
  );
}

function Paged({ path, children }: { path: string; children: (data: any) => React.ReactNode }) {
  const { t } = useI18n();
  const [page, setPage] = useState(0);
  const size = 50;
  const res = useFetch<any>(`${path}${path.includes('?') ? '&' : '?'}limit=${size}&offset=${page * size}`);
  const rows = res.data?.logs ?? res.data?.deliveries ?? [];
  return (
    <Loadable loading={res.loading} error={res.error}>
      {res.data && children(res.data)}
      <div className="row no-print" style={{ justifyContent: 'flex-end', padding: 12 }}>
        <button className="btn sm" disabled={page === 0} onClick={() => setPage(page - 1)}>{t('Previous')}</button>
        <button className="btn sm" disabled={rows.length < size} onClick={() => setPage(page + 1)}>{t('Next')}</button>
      </div>
    </Loadable>
  );
}

export function Admin() {
  const { t, dateTime, ago } = useI18n();
  const { can, me, refresh } = useSession();
  const tabs = [
    can('users.manage') && { id: 'users', label: t('Users') }, { id: 'rules', label: t('Sensor health rules') },
    can('org.manage') && { id: 'org', label: t('Organisation') }, { id: 'roles', label: t('Roles') },
    can('notifications.admin') && { id: 'deliveries', label: t('Notification log') }, can('audit.read') && { id: 'audit', label: t('Audit log') }, { id: 'system', label: t('System') },
  ].filter(Boolean) as Array<{ id: string; label: string }>;
  const [tab, setTab] = useState(tabs[0].id);
  const users = useFetch<{ users: any[] }>(tab === 'users' ? '/users' : null);
  const farms = useFetch<{ farms: any[] }>('/farms');
  const rules = useFetch<{ rules: any[] }>(tab === 'rules' ? '/alert-rules' : null);
  const roles = useFetch<any>(tab === 'roles' ? '/roles' : null);
  const settings = useFetch<any>(tab === 'system' || tab === 'org' ? '/settings' : null);
  const [userModal, setUserModal] = useState<any | null>(null);
  const org = useAction();
  const [orgName, setOrgName] = useState(me?.organization.name ?? '');
  const [defaults, setDefaults] = useState<Record<string, string>>({});
  const saveOrg = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await org.run(async () => {
      await api('/organization', { method: 'PATCH', body: { name: orgName } });
      for (const [k, v] of Object.entries(defaults)) await api(`/settings/${k}`, { method: 'PUT', body: { value: Number(v) } });
    }, t('Organisation saved'));
    if (ok !== undefined) { refresh(); settings.reload(); }
  };
  const farmName = (id: string) => farms.data?.farms.find((f) => f.id === id)?.name ?? '';
  const orgDefault = (k: string) => defaults[k] ?? String(settings.data?.organization?.[k] ?? '');

  return (
    <>
      <PageHead title={t('Administration')} sub={me?.organization.name} />
      <Tabs value={tab} onChange={setTab} items={tabs} />

      {tab === 'users' && (
        <Panel flush title={t('Users')} actions={<button className="btn primary sm" onClick={() => setUserModal({})}><Plus size={16} />{t('Add a user')}</button>}>
          <Loadable loading={users.loading} error={users.error}>
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t('Name')}</th><th>{t('Role')}</th><th>{t('Farms')}</th><th>{t('Last sign-in')}</th><th>{t('Status')}</th><th /></tr></thead>
              <tbody>{users.data?.users.map((u) => (
                <tr key={u.id}>
                  <td><span style={{ fontWeight: 550 }}>{u.full_name}</span><div className="muted small">{u.email}</div></td>
                  <td>{t(ROLE_LABEL[u.role])}</td>
                  <td className="small">{u.role === 'admin' ? t('All farms') : u.farm_ids.map(farmName).filter(Boolean).join(', ') || <span className="badge warn">{t('No farm assigned')}</span>}</td>
                  <td className="small">{u.last_login_at ? ago(u.last_login_at) : t('Never')}</td>
                  <td>{u.is_active ? <span className="badge good">{t('Active')}</span> : <span className="badge plain">{t('Deactivated')}</span>}</td>
                  <td className="n"><button className="btn sm" onClick={() => setUserModal(u)}>{t('Edit')}</button></td>
                </tr>
              ))}</tbody></table></div>
          </Loadable>
        </Panel>
      )}

      {tab === 'rules' && <Loadable loading={rules.loading} error={rules.error}><div className="stack">{rules.data?.rules.map((r) => <RuleCard key={r.kind} rule={r} onSaved={rules.reload} />)}</div></Loadable>}

      {tab === 'org' && (
        <Panel title={t('Organisation')}>
          <form className="stack" onSubmit={saveOrg} style={{ maxWidth: 560 }}>
            <FormError message={org.formError} />
            <Field label={t('Organisation name')}><input className="input" required value={orgName} onChange={(e) => setOrgName(e.target.value)} /></Field>
            <h3>{t('Defaults for new limits')}</h3>
            <div className="form-grid">
              <Field label={t('Remind every (minutes)')}><input className="input" inputMode="numeric" value={orgDefault('alerts.default_reminder_minutes')} onChange={(e) => setDefaults({ ...defaults, 'alerts.default_reminder_minutes': e.target.value })} /></Field>
              <Field label={t('Escalate after (minutes)')}><input className="input" inputMode="numeric" value={orgDefault('alerts.default_escalate_minutes')} onChange={(e) => setDefaults({ ...defaults, 'alerts.default_escalate_minutes': e.target.value })} /></Field>
            </div>
            <div><button className="btn primary" disabled={org.busy}>{t('Save changes')}</button></div>
          </form>
        </Panel>
      )}

      {tab === 'roles' && (
        <Panel flush title={t('What each role can do')}>
          <Loadable loading={roles.loading} error={roles.error}>
            {roles.data && <div className="table-wrap"><table className="table">
              <thead><tr><th>{t('Permission')}</th>{roles.data.roles.map((r: any) => <th key={r.key} style={{ textAlign: 'center' }}>{t(ROLE_LABEL[r.key])}</th>)}</tr></thead>
              <tbody>{roles.data.permissions.map((p: any) => (
                <tr key={p.key}><td>{t(p.description)}</td>
                  {roles.data.roles.map((r: any) => <td key={r.key} style={{ textAlign: 'center' }}>{r.permissions.includes(p.key) ? <><Check size={18} aria-hidden /><span className="sr-only">{t('Yes')}</span></> : <span className="sr-only">{t('No')}</span>}</td>)}</tr>
              ))}</tbody></table></div>}
          </Loadable>
        </Panel>
      )}

      {tab === 'deliveries' && (
        <Panel flush title={t('Notification log')}>
          <Paged path="/notifications/deliveries">{(d) => d.deliveries.length === 0 ? <Empty title={t('No notification was sent')} /> : (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t('When')}</th><th>{t('To')}</th><th>{t('Channel')}</th><th>{t('Message')}</th><th>{t('Result')}</th></tr></thead>
              <tbody>{d.deliveries.map((n: any) => (
                <tr key={n.id}><td className="small">{dateTime(n.created_at)}</td><td>{n.user_name}</td><td>{t(CHANNEL_LABEL[n.channel])}</td>
                  <td className="small"><span className="muted">{t(KIND[n.kind] ?? n.kind)}:</span> {n.title}{n.last_error && <div className="error-text">{n.last_error}</div>}</td>
                  <td><span className={`badge ${DELIVERY[n.status]?.tone ?? 'plain'}`}>{t(DELIVERY[n.status]?.label ?? n.status)}</span></td></tr>
              ))}</tbody></table></div>
          )}</Paged>
        </Panel>
      )}

      {tab === 'audit' && (
        <Panel flush title={t('Audit log')}>
          <Paged path="/audit-logs">{(d) => (
            <div className="table-wrap"><table className="table">
              <thead><tr><th>{t('When')}</th><th>{t('Who')}</th><th>{t('Action')}</th><th>{t('Subject')}</th><th>{t('Address')}</th></tr></thead>
              <tbody>{d.logs.map((l: any) => (
                <tr key={l.id}><td className="small">{dateTime(l.occurred_at)}</td><td>{l.user_name ?? l.actor ?? '–'}</td><td className="num">{l.action}</td>
                  <td className="small muted">{l.entity_type ?? ''}</td><td className="small num">{l.ip ?? ''}</td></tr>
              ))}</tbody></table></div>
          )}</Paged>
        </Panel>
      )}

      {tab === 'system' && (
        <div className="stack">
          <Panel title={t('Notification channels')}>
            <table className="table"><tbody>{Object.entries(me?.channels ?? {}).map(([c, s]) => (
              <tr key={c}><td>{t(CHANNEL_LABEL[c])}</td><td className="n">{s.mode === 'live' ? <span className="badge good">{t('Sending for real')}</span> : <span className="badge warn">{t('Simulated, not really sent')}</span>}</td></tr>
            ))}</tbody></table>
            <p className="muted small" style={{ marginTop: 10 }}>{t('Channels are switched to real delivery by the person who hosts the platform, by setting the provider credentials on the server.')}</p>
          </Panel>
          <Panel title={t('Data retention')}>
            <Loadable loading={settings.loading} error={settings.error}>
              {settings.data && <table className="table"><tbody>
                {[['retention.raw_measurement_days', 'Detailed measurements kept for (days)'], ['retention.notification_days', 'Notification history kept for (days)'], ['retention.audit_days', 'Audit log kept for (days)'], ['retention.rejected_days', 'Rejected readings kept for (days)']].map(([k, label]) => (
                  <tr key={k}><td>{t(label)}</td><td className="n num">{settings.data.platform[k]}</td></tr>
                ))}
              </tbody></table>}
            </Loadable>
            <p className="muted small" style={{ marginTop: 10 }}>{t('Hourly summaries are kept after detailed measurements are removed. Backup and restore are described in the deployment guide.')}</p>
          </Panel>
        </div>
      )}
      {userModal && <UserForm user={userModal.id ? userModal : undefined} farms={farms.data?.farms ?? []} onClose={() => setUserModal(null)} onSaved={users.reload} />}
    </>
  );
}
