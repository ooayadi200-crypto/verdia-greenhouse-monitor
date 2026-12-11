import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { translations } from './locales';

// ───────────────────────── API client ─────────────────────────
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: Array<{ path: string; message: string }>) {
    super(message);
  }
}

export async function api<T = any>(path: string, opts: { method?: string; body?: unknown } = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api/v1${path}`, {
      method: opts.method ?? (opts.body !== undefined ? 'POST' : 'GET'),
      credentials: 'same-origin',
      headers: { 'X-Requested-With': 'verdia', ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network', 'Cannot reach the server. Check your connection.');
  }
  if (res.status === 401 && !path.startsWith('/auth/')) window.dispatchEvent(new Event('verdia:signed-out'));
  const json = await res.json().catch(() => null);
  if (!res.ok) throw new ApiError(res.status, json?.error?.code ?? 'error', json?.error?.message ?? `Request failed (${res.status})`, json?.error?.details);
  return json as T;
}

/** Data hook: loads `path`, exposes reload(). Pass null to skip. */
export function useFetch<T = any>(path: string | null) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiError | null>(null);
  const [loading, setLoading] = useState(Boolean(path));
  const seq = useRef(0);
  const reload = useCallback(async () => {
    if (!path) return;
    const mine = ++seq.current;
    try {
      const d = await api<T>(path);
      if (mine === seq.current) { setData(d); setError(null); }
    } catch (e) {
      if (mine === seq.current) setError(e as ApiError);
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [path]);
  useEffect(() => { setLoading(Boolean(path)); reload(); }, [reload, path]);
  return { data, error, loading, reload };
}

// ───────────────────────── Internationalisation ─────────────────────────
export type Locale = 'en' | 'fr' | 'ar';
export const LOCALES: Array<{ code: Locale; label: string }> = [
  { code: 'en', label: 'English' }, { code: 'fr', label: 'Français' }, { code: 'ar', label: 'العربية' },
];
// Western digits everywhere (sensor values are read against equipment that uses them).
const INTL: Record<Locale, string> = { en: 'en-GB', fr: 'fr-FR', ar: 'ar-u-nu-latn' };

interface I18n {
  locale: Locale;
  setLocale: (l: Locale) => void;
  /** Translate an English source string; {name} placeholders are replaced from vars. */
  t: (text: string, vars?: Record<string, string | number>) => string;
  num: (v: number | null | undefined, decimals?: number) => string;
  dateTime: (v: string | Date | null | undefined) => string;
  time: (v: string | Date) => string;
  date: (v: string | Date) => string;
  ago: (v: string | Date | null | undefined) => string;
}
const I18nContext = createContext<I18n>(null as any);
export const useI18n = () => useContext(I18nContext);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => {
    const saved = localStorage.getItem('verdia.locale') as Locale | null;
    if (saved && ['en', 'fr', 'ar'].includes(saved)) return saved;
    const nav = navigator.language.slice(0, 2);
    return nav === 'fr' || nav === 'ar' ? nav : 'en';
  });
  useEffect(() => {
    document.documentElement.lang = locale;
    document.documentElement.dir = locale === 'ar' ? 'rtl' : 'ltr';
  }, [locale]);
  const value = useMemo<I18n>(() => {
    const tag = INTL[locale];
    const dict = locale === 'en' ? null : translations[locale];
    const rtf = new Intl.RelativeTimeFormat(tag, { numeric: 'auto', style: 'short' });
    const toDate = (v: string | Date) => (v instanceof Date ? v : new Date(v));
    return {
      locale,
      setLocale: (l) => { localStorage.setItem('verdia.locale', l); setLocaleState(l); },
      t: (text, vars) => {
        const out = dict?.[text] ?? text;
        return vars ? out.replace(/\{(\w+)\}/g, (_, k) => String(vars[k] ?? '')) : out;
      },
      num: (v, decimals = 1) => (v === null || v === undefined || Number.isNaN(v) ? '–'
        : new Intl.NumberFormat(tag, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }).format(v)),
      dateTime: (v) => (v ? new Intl.DateTimeFormat(tag, { dateStyle: 'medium', timeStyle: 'short' }).format(toDate(v)) : '–'),
      time: (v) => new Intl.DateTimeFormat(tag, { hour: '2-digit', minute: '2-digit' }).format(toDate(v)),
      date: (v) => new Intl.DateTimeFormat(tag, { day: 'numeric', month: 'short' }).format(toDate(v)),
      ago: (v) => {
        if (!v) return '–';
        const s = Math.round((toDate(v).getTime() - Date.now()) / 1000);
        const abs = Math.abs(s);
        if (abs < 60) return rtf.format(Math.min(0, s), 'second');
        if (abs < 3600) return rtf.format(Math.round(s / 60), 'minute');
        if (abs < 86400) return rtf.format(Math.round(s / 3600), 'hour');
        return rtf.format(Math.round(s / 86400), 'day');
      },
    };
  }, [locale]);
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

// ───────────────────────── Theme ─────────────────────────
export type ThemeChoice = 'system' | 'light' | 'dark';
export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(() => (localStorage.getItem('verdia.theme') as ThemeChoice) || 'system');
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const apply = () => {
      const dark = choice === 'dark' || (choice === 'system' && mq.matches);
      document.documentElement.dataset.theme = dark ? 'dark' : 'light';
      document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#17211d' : '#1f6b4a');
    };
    apply();
    mq.addEventListener('change', apply);
    return () => mq.removeEventListener('change', apply);
  }, [choice]);
  return { choice, setChoice: (c: ThemeChoice) => { localStorage.setItem('verdia.theme', c); setChoice(c); } };
}

// ───────────────────────── Session ─────────────────────────
export interface Me {
  user: { id: string; email: string; fullName: string; role: string; locale: Locale; phone: string | null; telegramChatId: string | null };
  organization: { id: string; name: string; timezone: string };
  permissions: string[];
  farmIds: string[] | null;
  channels: Record<string, { configured: boolean; mode: 'live' | 'simulated' }>;
  vapidPublicKey: string | null;
  appName: string;
  /** false on serverless hosting: the app refreshes on a timer instead of receiving live events. */
  liveStream?: boolean;
}
interface Session { me: Me | null; loading: boolean; refresh: () => Promise<void>; signOut: () => Promise<void>; can: (permission: string) => boolean }
const SessionContext = createContext<Session>(null as any);
export const useSession = () => useContext(SessionContext);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [me, setMe] = useState<Me | null>(null);
  const [loading, setLoading] = useState(true);
  const { setLocale } = useI18n();
  const refresh = useCallback(async () => {
    try {
      const data = await api<Me>('/auth/me');
      setMe(data);
      if (!localStorage.getItem('verdia.locale')) setLocale(data.user.locale);
    } catch {
      setMe(null);
    } finally {
      setLoading(false);
    }
  }, [setLocale]);
  useEffect(() => { refresh(); }, [refresh]);
  useEffect(() => {
    const onOut = () => setMe(null);
    window.addEventListener('verdia:signed-out', onOut);
    return () => window.removeEventListener('verdia:signed-out', onOut);
  }, []);
  const value = useMemo<Session>(() => ({
    me, loading, refresh,
    signOut: async () => { await api('/auth/logout', { method: 'POST', body: {} }).catch(() => undefined); setMe(null); },
    can: (p) => Boolean(me?.permissions.includes(p)),
  }), [me, loading, refresh]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

// ───────────────────────── Live updates (Server-Sent Events) ─────────────────────────
type LiveListener = (type: string, data: any) => void;
interface Live { connected: boolean; polling: boolean; subscribe: (fn: LiveListener) => () => void }
const LiveContext = createContext<Live>({ connected: false, polling: false, subscribe: () => () => undefined });
const LIVE_TYPES = ['measurement', 'alert', 'device', 'notification'];
export const POLL_SECONDS = 15;

export function LiveProvider({ children, polling = false }: { children: ReactNode; polling?: boolean }) {
  const [connected, setConnected] = useState(false);
  const listeners = useRef(new Set<LiveListener>());
  useEffect(() => {
    if (polling) {
      // No event stream available: ask every screen to refresh on a timer while the tab is visible.
      setConnected(true);
      const timer = setInterval(() => {
        if (document.visibilityState === 'visible') for (const type of LIVE_TYPES) listeners.current.forEach((fn) => fn(type, {}));
      }, POLL_SECONDS * 1000);
      return () => clearInterval(timer);
    }
    // EventSource reconnects by itself after network drops or server restarts.
    const es = new EventSource('/api/v1/stream');
    es.addEventListener('hello', () => setConnected(true));
    es.onerror = () => setConnected(false);
    for (const type of LIVE_TYPES) {
      es.addEventListener(type, (e) => {
        const data = JSON.parse((e as MessageEvent).data);
        listeners.current.forEach((fn) => fn(type, data));
      });
    }
    return () => es.close();
  }, [polling]);
  const value = useMemo<Live>(() => ({
    connected,
    polling,
    subscribe: (fn) => { listeners.current.add(fn); return () => { listeners.current.delete(fn); }; },
  }), [connected, polling]);
  return <LiveContext.Provider value={value}>{children}</LiveContext.Provider>;
}
export const useLiveStatus = () => useContext(LiveContext).connected;
export const useLivePolling = () => useContext(LiveContext).polling;

/** Calls `onChange` (throttled) when a live event of one of the given types arrives. */
export function useLiveRefresh(types: string[], onChange: () => void, throttleMs = 2500) {
  const { subscribe } = useContext(LiveContext);
  const cb = useRef(onChange);
  cb.current = onChange;
  const key = types.join(',');
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = 0;
    const off = subscribe((type) => {
      if (!key.split(',').includes(type) || timer) return;
      const wait = Math.max(0, throttleMs - (Date.now() - last));
      timer = setTimeout(() => { timer = null; last = Date.now(); cb.current(); }, wait);
    });
    return () => { off(); if (timer) clearTimeout(timer); };
  }, [subscribe, key, throttleMs]);
}

// ───────────────────────── Toasts ─────────────────────────
interface ToastApi { ok: (message: string) => void; fail: (error: unknown) => void }
const ToastContext = createContext<ToastApi>(null as any);
export const useToast = () => useContext(ToastContext);
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Array<{ id: number; message: string; error: boolean }>>([]);
  const push = useCallback((message: string, error: boolean) => {
    const id = Date.now() + Math.random();
    setItems((list) => [...list.slice(-2), { id, message, error }]);
    setTimeout(() => setItems((list) => list.filter((i) => i.id !== id)), error ? 7000 : 3500);
  }, []);
  const value = useMemo<ToastApi>(() => ({
    ok: (m) => push(m, false),
    fail: (e) => push(e instanceof Error ? e.message : String(e), true),
  }), [push]);
  return (
    <ToastContext.Provider value={value}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((i) => <div key={i.id} className={`toast${i.error ? ' error' : ''}`}>{i.message}</div>)}
      </div>
    </ToastContext.Provider>
  );
}

// ───────────────────────── Shared domain helpers ─────────────────────────
export interface MetricType { key: string; name: string; unit: string; decimals: number; valid_min: number; valid_max: number; is_derived: boolean; is_diagnostic: boolean }
const MetricContext = createContext<Record<string, MetricType>>({});
export const useMetrics = () => useContext(MetricContext);
export function MetricProvider({ children }: { children: ReactNode }) {
  const { data } = useFetch<{ metricTypes: MetricType[] }>('/metric-types');
  const map = useMemo(() => Object.fromEntries((data?.metricTypes ?? []).map((m) => [m.key, m])), [data]);
  return <MetricContext.Provider value={map}>{children}</MetricContext.Provider>;
}
/** Localised measurement name, falling back to the server's English name. */
export function useMetricName() {
  const { t } = useI18n();
  const metrics = useMetrics();
  return (key: string | null | undefined) => (key ? t(metrics[key]?.name ?? key) : '');
}

export interface Limits { warnMin: number | null; warnMax: number | null; critMin: number | null; critMax: number | null }
export const levelTone = (level: string | undefined) => (level?.startsWith('crit') ? 'crit' : level?.startsWith('warn') ? 'warn' : 'good');
export const SERIES_COLORS = ['var(--s1)', 'var(--s2)', 'var(--s3)', 'var(--s4)', 'var(--s5)', 'var(--s6)'];
