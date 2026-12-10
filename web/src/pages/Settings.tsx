import { useEffect, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { LogOut } from 'lucide-react';
import { api, LOCALES, useFetch, useI18n, useLiveRefresh, useSession, useTheme, useToast, type Locale, type ThemeChoice } from '../lib';
import { Empty, Field, FormError, Loadable, PageHead, Panel, Segmented, SeverityIcon, Tabs, useAction } from '../ui';
import { CHANNEL_LABEL } from './GreenhouseDetail';

function b64ToBytes(base64: string) {
  const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function Inbox() {
  const { t, ago } = useI18n();
  const inbox = useFetch<{ unread: number; notifications: any[] }>('/notifications?limit=40');
  useLiveRefresh(['notification'], inbox.reload, 1500);
  const markAll = async () => { await api('/notifications/read', { body: {} }); inbox.reload(); };
  return (
    <Panel flush title={t('Notifications')} actions={!!inbox.data?.unread && <button className="btn sm" onClick={markAll}>{t('Mark all as read')}</button>}>
      <Loadable loading={inbox.loading} error={inbox.error}>
        {inbox.data?.notifications.length === 0 ? <Empty title={t('No notifications yet')}>{t('Alerts for your farms appear here.')}</Empty> : inbox.data?.notifications.map((n) => {
          const body = <><SeverityIcon severity={n.severity ?? 'warning'} resolved={n.kind === 'recovery' || n.kind === 'test'} />
            <div className="grow"><div style={{ fontWeight: n.read_at ? 400 : 650 }}>{n.title}</div><div className="muted small" style={{ whiteSpace: 'pre-line' }}>{n.body}</div><div className="muted small">{ago(n.created_at)}</div></div></>;
          return n.alert_id ? <Link key={n.id} to={`/alerts/${n.alert_id}`} className="list-item">{body}</Link> : <div key={n.id} className="list-item">{body}</div>;
        })}
      </Loadable>
    </Panel>
  );
}

function Channels() {
  const { t } = useI18n();
  const { me } = useSession();
  const toast = useToast();
  const prefs = useFetch<any>('/notifications/preferences');
  const act = useAction();
  const [list, setList] = useState<any[] | null>(null);
  useEffect(() => { if (prefs.data) setList(prefs.data.preferences); }, [prefs.data]);
  const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

  const save = () => act.run(() => api('/notifications/preferences', { method: 'PUT', body: { preferences: list } }), t('Preferences saved'));
  const test = async (channel: string) => {
    const res = await act.run(() => api<{ mode: string }>('/notifications/test', { body: { channel } }));
    if (res) toast.ok(res.mode === 'live' ? t('Test sent') : t('Test recorded. This channel is simulated: nothing was really sent.'));
  };
  const enablePush = () => act.run(async () => {
    if (!me?.vapidPublicKey) throw new Error(t('Push notifications are not configured on this server.'));
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) throw new Error(t('Push notifications need the installed version of the app (production build over HTTPS).'));
    if ((await Notification.requestPermission()) !== 'granted') throw new Error(t('Notifications are blocked for this site in your browser settings.'));
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(me.vapidPublicKey) });
    await api('/notifications/push-subscriptions', { body: sub.toJSON() });
    prefs.reload();
  }, t('Push notifications enabled on this device'));

  return (
    <Panel title={t('How you are notified')}>
      <Loadable loading={prefs.loading || !list} error={prefs.error}>
        {list && <div className="stack">
          <FormError message={act.formError} />
          <div className="table-wrap"><table className="table">
            <thead><tr><th>{t('Channel')}</th><th>{t('Notify me')}</th><th>{t('For')}</th><th>{t('Delivery')}</th><th /></tr></thead>
            <tbody>{list.map((p, i) => {
              const status = prefs.data.channels[p.channel];
              return (
                <tr key={p.channel}>
                  <td style={{ fontWeight: 550 }}>{t(CHANNEL_LABEL[p.channel])}</td>
                  <td><label className="check"><input type="checkbox" checked={p.enabled} onChange={(e) => setList(list.map((x, j) => (j === i ? { ...x, enabled: e.target.checked } : x)))} /><span className="sr-only">{t(CHANNEL_LABEL[p.channel])}</span></label></td>
                  <td><select className="input" style={{ minWidth: 150 }} value={p.minSeverity} onChange={(e) => setList(list.map((x, j) => (j === i ? { ...x, minSeverity: e.target.value } : x)))}>
                    <option value="warning">{t('Warnings and critical')}</option><option value="critical">{t('Critical only')}</option></select></td>
                  <td>{status.mode === 'live' ? <span className="badge good">{t('Sending for real')}</span> : <span className="badge warn">{t('Simulated, not really sent')}</span>}</td>
                  <td className="n"><button className="btn sm" disabled={act.busy} onClick={() => test(p.channel)}>{t('Send a test')}</button></td>
                </tr>
              );
            })}</tbody></table></div>
          <div className="row">
            <button className="btn primary" disabled={act.busy} onClick={save}>{t('Save preferences')}</button>
            {pushSupported && <button className="btn" disabled={act.busy} onClick={enablePush}>{t('Enable push on this device')}</button>}
            <span className="muted small">{t('{n} devices receive push notifications', { n: prefs.data.pushSubscriptions })}</span>
          </div>
          <p className="muted small">{t('SMS needs your phone number and Telegram needs your chat ID. Add them in your profile.')}</p>
        </div>}
      </Loadable>
    </Panel>
  );
}

function Profile() {
  const { t, locale, setLocale } = useI18n();
  const { me, refresh } = useSession();
  const theme = useTheme();
  const { busy, run, formError, fieldErrors } = useAction();
  const [f, setF] = useState({ fullName: me!.user.fullName, phone: me!.user.phone ?? '', telegramChatId: me!.user.telegramChatId ?? '' });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await run(() => api('/auth/me', { method: 'PATCH', body: { fullName: f.fullName, phone: f.phone || null, telegramChatId: f.telegramChatId || null, locale } }), t('Profile saved'));
    if (ok) refresh();
  };
  const changeLocale = (l: Locale) => { setLocale(l); api('/auth/me', { method: 'PATCH', body: { locale: l } }).catch(() => undefined); };
  return (
    <div className="stack">
      <Panel title={t('Language and appearance')}>
        <div className="form-grid" style={{ maxWidth: 560 }}>
          <Field label={t('Language')} hint={t('Also used for the notifications you receive.')}><select className="input" value={locale} onChange={(e) => changeLocale(e.target.value as Locale)}>
            {LOCALES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}</select></Field>
          <div className="field"><span>{t('Appearance')}</span>
            <Segmented label={t('Appearance')} value={theme.choice} onChange={(v) => theme.setChoice(v as ThemeChoice)} items={[{ id: 'system', label: t('Match device') }, { id: 'light', label: t('Light') }, { id: 'dark', label: t('Dark') }]} /></div>
        </div>
      </Panel>
      <Panel title={t('Your profile')}>
        <form className="stack" onSubmit={submit} style={{ maxWidth: 560 }}>
          <FormError message={formError} />
          <Field label={t('Full name')} error={fieldErrors.fullName}><input className="input" required value={f.fullName} onChange={(e) => setF({ ...f, fullName: e.target.value })} /></Field>
          <Field label={t('E-mail address')}><input className="input" disabled value={me!.user.email} /></Field>
          <div className="form-grid">
            <Field label={t('Mobile number')} hint={t('International format, e.g. +216 20 000 000. Used for SMS alerts.')} error={fieldErrors.phone}><input className="input num" type="tel" value={f.phone} onChange={(e) => setF({ ...f, phone: e.target.value })} /></Field>
            <Field label={t('Telegram chat ID')} hint={t('The number your Telegram bot reports for your chat.')} error={fieldErrors.telegramChatId}><input className="input num" inputMode="numeric" value={f.telegramChatId} onChange={(e) => setF({ ...f, telegramChatId: e.target.value })} /></Field>
          </div>
          <div><button className="btn primary" disabled={busy}>{t('Save profile')}</button></div>
        </form>
      </Panel>
    </div>
  );
}

function Security() {
  const { t, dateTime, ago } = useI18n();
  const sessions = useFetch<{ sessions: any[] }>('/auth/sessions');
  const pw = useAction();
  const act = useAction();
  const [f, setF] = useState({ currentPassword: '', newPassword: '' });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const ok = await pw.run(() => api('/auth/password/change', { body: f }), t('Password changed. Other devices were signed out.'));
    if (ok) { setF({ currentPassword: '', newPassword: '' }); sessions.reload(); }
  };
  const revoke = async (id: string) => { await act.run(() => api(`/auth/sessions/${id}`, { method: 'DELETE' }), t('Device signed out')); sessions.reload(); };
  return (
    <div className="stack">
      <Panel title={t('Change password')}>
        <form className="stack" onSubmit={submit} style={{ maxWidth: 420 }}>
          <FormError message={pw.formError} />
          <Field label={t('Current password')}><input className="input" type="password" autoComplete="current-password" required value={f.currentPassword} onChange={(e) => setF({ ...f, currentPassword: e.target.value })} /></Field>
          <Field label={t('New password')} hint={t('At least 10 characters, with letters and digits.')}><input className="input" type="password" autoComplete="new-password" required value={f.newPassword} onChange={(e) => setF({ ...f, newPassword: e.target.value })} /></Field>
          <div><button className="btn primary" disabled={pw.busy}>{t('Change password')}</button></div>
        </form>
      </Panel>
      <Panel flush title={t('Where you are signed in')}>
        <Loadable loading={sessions.loading} error={sessions.error}>
          {sessions.data?.sessions.map((s) => (
            <div key={s.id} className="list-item">
              <div className="grow">
                <div style={{ fontWeight: 550 }}>{s.current ? t('This device') : t('Another device')} <span className="muted small num">{s.ip}</span></div>
                <div className="muted small" style={{ overflowWrap: 'anywhere' }}>{s.user_agent}</div>
                <div className="muted small">{t('Signed in {when}', { when: dateTime(s.created_at) })}, {t('last active {when}', { when: ago(s.last_seen_at) })}</div>
              </div>
              {!s.current && <button className="btn sm" disabled={act.busy} onClick={() => revoke(s.id)}>{t('Sign out')}</button>}
            </div>
          ))}
        </Loadable>
      </Panel>
    </div>
  );
}

export function Settings() {
  const { t } = useI18n();
  const { me, signOut, can } = useSession();
  const [tab, setTab] = useState<'inbox' | 'channels' | 'profile' | 'security'>('inbox');
  return (
    <>
      <PageHead title={t('Settings')} sub={`${me?.user.fullName}, ${me?.organization.name}`}>
        {(can('users.manage') || can('thresholds.manage')) && <Link className="btn" to="/admin">{t('Administration')}</Link>}
        <button className="btn" onClick={signOut}><LogOut size={18} />{t('Sign out')}</button>
      </PageHead>
      <Tabs value={tab} onChange={setTab} items={[{ id: 'inbox', label: t('Notifications') }, { id: 'channels', label: t('Notification channels') }, { id: 'profile', label: t('Profile') }, { id: 'security', label: t('Security') }]} />
      {tab === 'inbox' && <Inbox />}
      {tab === 'channels' && <Channels />}
      {tab === 'profile' && <Profile />}
      {tab === 'security' && <Security />}
    </>
  );
}
