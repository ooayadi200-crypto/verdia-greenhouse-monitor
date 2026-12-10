import { useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { api, LOCALES, useI18n, useSession, type Locale } from '../lib';
import { Field, FormError, RangeBar, useAction } from '../ui';

/** Sign-in, sign-up, forgot-password and reset-password share one frame. */
export function AuthPage() {
  const { t, locale, setLocale, num } = useI18n();
  const { pathname } = useLocation();
  const mode = pathname === '/register' ? 'register' : pathname === '/forgot-password' ? 'forgot' : pathname === '/reset-password' ? 'reset' : 'login';
  const demo = [
    { name: t('Air temperature'), value: 24.6, unit: '°C', limits: { warnMin: 16, warnMax: 28, critMin: 12, critMax: 33 } },
    { name: t('Relative humidity'), value: 88, unit: '%', limits: { warnMin: 55, warnMax: 85, critMin: 40, critMax: 95 } },
    { name: t('Soil moisture'), value: 52, unit: '%', limits: { warnMin: 40, warnMax: 80, critMin: 30, critMax: null } },
  ];
  return (
    <div className="auth">
      <section className="auth-side">
        <div className="brand" style={{ padding: 0 }}><img src="/icon.svg" alt="" />Verdia</div>
        <div>
          <h1>{t('Know what every greenhouse is doing, wherever you are.')}</h1>
          <p style={{ marginTop: 14, maxWidth: '44ch', opacity: 0.9 }}>{t('Live sensor readings, your own limits for each crop, and an alert the moment something leaves its range.')}</p>
        </div>
        <div className="demo-strip" style={{ display: 'grid', gap: 18, maxWidth: 420 }} aria-hidden>
          {demo.map((d) => (
            <div key={d.name}>
              <div className="row" style={{ justifyContent: 'space-between', marginBottom: 8 }}><span>{d.name}</span><b className="num">{num(d.value, 1)} {d.unit}</b></div>
              <RangeBar value={d.value} limits={d.limits} ticks />
            </div>
          ))}
        </div>
      </section>
      <section className="auth-form">
        <div>
          <label className="field" style={{ alignSelf: 'flex-end', flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <span className="sr-only">{t('Language')}</span>
            <select className="input" style={{ width: 'auto' }} value={locale} onChange={(e) => setLocale(e.target.value as Locale)}>
              {LOCALES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
            </select>
          </label>
          {mode === 'login' && <Login />}
          {mode === 'register' && <Register />}
          {mode === 'forgot' && <Forgot />}
          {mode === 'reset' && <Reset />}
        </div>
      </section>
    </div>
  );
}

function Login() {
  const { t } = useI18n();
  const { refresh } = useSession();
  const { busy, run, formError } = useAction();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => { await api('/auth/login', { body: { email, password } }); await refresh(); });
  };
  return (
    <form className="stack" onSubmit={submit}>
      <h2 style={{ fontSize: '1.5rem' }}>{t('Sign in')}</h2>
      <FormError message={formError} />
      <Field label={t('E-mail address')}><input className="input" type="email" autoComplete="username" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
      <Field label={t('Password')}><input className="input" type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <button className="btn primary" disabled={busy}>{t('Sign in')}</button>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <Link to="/forgot-password">{t('Forgot your password?')}</Link>
        <Link to="/register">{t('Create an organisation')}</Link>
      </div>
    </form>
  );
}

function Register() {
  const { t, locale } = useI18n();
  const { refresh } = useSession();
  const { busy, run, formError, fieldErrors } = useAction();
  const [f, setF] = useState({ organizationName: '', fullName: '', email: '', password: '' });
  const set = (k: keyof typeof f) => (e: any) => setF({ ...f, [k]: e.target.value });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => {
      await api('/auth/register', { body: { ...f, locale, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC' } });
      await refresh();
    });
  };
  return (
    <form className="stack" onSubmit={submit}>
      <h2 style={{ fontSize: '1.5rem' }}>{t('Create an organisation')}</h2>
      <p className="muted">{t('You become its administrator and can invite your team afterwards.')}</p>
      <FormError message={formError} />
      <Field label={t('Farm business name')} error={fieldErrors.organizationName}><input className="input" required value={f.organizationName} onChange={set('organizationName')} /></Field>
      <Field label={t('Your name')} error={fieldErrors.fullName}><input className="input" required autoComplete="name" value={f.fullName} onChange={set('fullName')} /></Field>
      <Field label={t('E-mail address')} error={fieldErrors.email}><input className="input" type="email" required autoComplete="username" value={f.email} onChange={set('email')} /></Field>
      <Field label={t('Password')} hint={t('At least 10 characters, with letters and digits.')}><input className="input" type="password" required autoComplete="new-password" value={f.password} onChange={set('password')} /></Field>
      <button className="btn primary" disabled={busy}>{t('Create organisation')}</button>
      <Link to="/login">{t('I already have an account')}</Link>
    </form>
  );
}

function Forgot() {
  const { t } = useI18n();
  const { busy, run, formError } = useAction();
  const [email, setEmail] = useState('');
  const [sent, setSent] = useState(false);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => { await api('/auth/password/forgot', { body: { email } }); setSent(true); });
  };
  return (
    <form className="stack" onSubmit={submit}>
      <h2 style={{ fontSize: '1.5rem' }}>{t('Reset your password')}</h2>
      {sent ? <div className="notice">{t('If this address has an account, a reset link is on its way. The link works for 60 minutes.')}</div> : <>
        <FormError message={formError} />
        <Field label={t('E-mail address')}><input className="input" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
        <button className="btn primary" disabled={busy}>{t('Send reset link')}</button>
      </>}
      <Link to="/login">{t('Back to sign in')}</Link>
    </form>
  );
}

function Reset() {
  const { t } = useI18n();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { busy, run, formError } = useAction();
  const [password, setPassword] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    run(async () => { await api('/auth/password/reset', { body: { token: params.get('token') ?? '', password } }); navigate('/login'); }, t('Password changed. Sign in with your new password.'));
  };
  return (
    <form className="stack" onSubmit={submit}>
      <h2 style={{ fontSize: '1.5rem' }}>{t('Choose a new password')}</h2>
      <FormError message={formError} />
      <Field label={t('New password')} hint={t('At least 10 characters, with letters and digits.')}><input className="input" type="password" required autoComplete="new-password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>
      <button className="btn primary" disabled={busy}>{t('Save new password')}</button>
      <Link to="/login">{t('Back to sign in')}</Link>
    </form>
  );
}
