import { StrictMode, useEffect, useState, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, NavLink, Navigate, Route, Routes, useLocation } from 'react-router-dom';
import { Bell, Cpu, FileBarChart, LayoutDashboard, Settings as SettingsIcon, ShieldCheck, Sprout, TriangleAlert, WifiOff } from 'lucide-react';
import '@fontsource-variable/readex-pro';
import './styles.css';
import { api, I18nProvider, LiveProvider, MetricProvider, SessionProvider, ToastProvider, useFetch, useI18n, useLivePolling, useLiveRefresh, useLiveStatus, useSession, useTheme } from './lib';
import { Spinner } from './ui';
import { AuthPage } from './pages/Auth';
import { Dashboard } from './pages/Dashboard';
import { Greenhouses } from './pages/Greenhouses';
import { GreenhouseDetail } from './pages/GreenhouseDetail';
import { Devices } from './pages/Devices';
import { AlertDetail, Alerts } from './pages/Alerts';
import { Reports } from './pages/Reports';
import { Admin } from './pages/Admin';
import { Settings } from './pages/Settings';

function Shell({ children }: { children: ReactNode }) {
  const { t } = useI18n();
  const { me, can } = useSession();
  const live = useLiveStatus();
  const polling = useLivePolling();
  const liveLabel = polling ? t('Refreshes every 15 seconds') : live ? t('Live updates on') : t('Reconnecting…');
  const alerts = useFetch<{ total: number }>('/alerts?status=open&limit=1');
  const inbox = useFetch<{ unread: number }>('/notifications?limit=1');
  useLiveRefresh(['alert', 'notification'], () => { alerts.reload(); inbox.reload(); });
  const [online, setOnline] = useState(navigator.onLine);
  useEffect(() => {
    const on = () => setOnline(true), off = () => setOnline(false);
    window.addEventListener('online', on); window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  const open = alerts.data?.total ?? 0;
  const items = [
    { to: '/', label: t('Overview'), icon: LayoutDashboard, end: true },
    { to: '/greenhouses', label: t('Greenhouses'), icon: Sprout },
    { to: '/alerts', label: t('Alerts'), icon: TriangleAlert, count: open },
    { to: '/reports', label: t('Reports'), icon: FileBarChart, hide: !can('reports.read') },
    { to: '/devices', label: t('Sensors'), icon: Cpu },
    { to: '/admin', label: t('Administration'), icon: ShieldCheck, hide: !(can('users.manage') || can('thresholds.manage') || can('audit.read')), desktopOnly: true },
    { to: '/settings', label: t('Settings'), icon: SettingsIcon, count: inbox.data?.unread ?? 0, quiet: true },
  ].filter((i) => !i.hide);
  return (
    <div className="app">
      <aside className="sidebar">
        <Link to="/" className="brand" style={{ color: 'inherit', textDecoration: 'none' }}><img src="/icon.svg" alt="" />{me?.appName ?? 'Verdia'}</Link>
        <nav aria-label={t('Main')}>
          {items.map((i) => (
            <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => `nav-link${isActive ? ' active' : ''}`}>
              <i.icon size={20} aria-hidden />{i.label}
              {!!i.count && <span className="nav-count" style={i.quiet ? { background: 'var(--link)' } : undefined}>{i.count}<span className="sr-only"> {i.quiet ? t('unread notifications') : t('alerts not acknowledged')}</span></span>}
            </NavLink>
          ))}
        </nav>
        <div className="sidebar-foot">
          <div style={{ fontWeight: 550 }}>{me?.user.fullName}</div>
          <div className="muted">{me?.organization.name}</div>
          <div className="row muted" style={{ marginTop: 8, gap: 8 }}><span className={`live-dot${live ? ' on' : ''}`} />{liveLabel}</div>
        </div>
      </aside>
      <div style={{ minWidth: 0 }}>
        <header className="topbar">
          <Link to="/" className="brand" style={{ color: 'inherit', textDecoration: 'none' }}><img src="/icon.svg" alt="" />{me?.appName ?? 'Verdia'}</Link>
          <span style={{ marginInlineStart: 'auto' }} className="row">
            <span className={`live-dot${live ? ' on' : ''}`} title={liveLabel} />
            <Link to="/settings" className="btn ghost icon" aria-label={t('Settings')}><Bell size={20} />{!!inbox.data?.unread && <span className="sr-only">{inbox.data.unread}</span>}</Link>
          </span>
        </header>
        {!online && <div className="notice warn" role="status" style={{ borderRadius: 0 }}><WifiOff size={18} /><div>{t('You are offline. Values shown may be out of date.')}</div></div>}
        <main className="main">{children}</main>
      </div>
      <nav className="tabbar" aria-label={t('Main')}>
        {items.filter((i) => !i.desktopOnly).slice(0, 5).map((i) => (
          <NavLink key={i.to} to={i.to} end={i.end} className={({ isActive }) => `tab${isActive ? ' active' : ''}`}>
            <i.icon size={22} aria-hidden />{i.label}
            {!!i.count && !i.quiet && <span className="nav-count">{i.count}</span>}
          </NavLink>
        ))}
        <NavLink to="/settings" className={({ isActive }) => `tab${isActive ? ' active' : ''}`}><SettingsIcon size={22} aria-hidden />{t('Settings')}</NavLink>
      </nav>
    </div>
  );
}

function App() {
  useTheme();
  const { me, loading } = useSession();
  const location = useLocation();
  if (loading) return <Spinner />;
  const publicPath = ['/login', '/register', '/forgot-password', '/reset-password'].includes(location.pathname);
  if (!me) return publicPath ? <AuthPage /> : <Navigate to="/login" replace state={{ from: location.pathname }} />;
  if (publicPath) return <Navigate to="/" replace />;
  return (
    <LiveProvider polling={me.liveStream === false}>
      <MetricProvider>
        <Shell>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/greenhouses" element={<Greenhouses />} />
            <Route path="/greenhouses/:id" element={<GreenhouseDetail />} />
            <Route path="/devices" element={<Devices />} />
            <Route path="/alerts" element={<Alerts />} />
            <Route path="/alerts/:id" element={<AlertDetail />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/admin" element={<Admin />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Shell>
      </MetricProvider>
    </LiveProvider>
  );
}

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => { navigator.serviceWorker.register('/sw.js').catch(() => undefined); });
}
void api; // keep the API client in the main chunk

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <I18nProvider>
        <ToastProvider>
          <SessionProvider><App /></SessionProvider>
        </ToastProvider>
      </I18nProvider>
    </BrowserRouter>
  </StrictMode>,
);
