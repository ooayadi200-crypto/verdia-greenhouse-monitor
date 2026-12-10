import { useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, CircleSlash, OctagonAlert, WifiOff, X } from 'lucide-react';
import { ApiError, useI18n, useToast, type Limits } from './lib';

export function Spinner() {
  const { t } = useI18n();
  return <div className="center"><div className="spinner" role="status" aria-label={t('Loading')} /></div>;
}

export function Loadable({ loading, error, children }: { loading: boolean; error: ApiError | null; children: ReactNode }) {
  const { t } = useI18n();
  if (error) return <div className="notice crit" role="alert"><OctagonAlert size={18} /><div>{t('Could not load this data.')} {error.message}</div></div>;
  if (loading) return <Spinner />;
  return <>{children}</>;
}

export function Empty({ title, children, action }: { title: string; children?: ReactNode; action?: ReactNode }) {
  return <div className="empty"><h3>{title}</h3>{children && <p>{children}</p>}{action && <div className="actions">{action}</div>}</div>;
}

export function PageHead({ title, sub, children }: { title: string; sub?: ReactNode; children?: ReactNode }) {
  return (
    <header className="page-head">
      <div><h1>{title}</h1>{sub && <p className="muted">{sub}</p>}</div>
      {children && <div className="actions no-print">{children}</div>}
    </header>
  );
}

export function Panel({ title, actions, children, flush }: { title?: string; actions?: ReactNode; children: ReactNode; flush?: boolean }) {
  return (
    <section className="panel">
      {(title || actions) && <div className="panel-head" style={flush ? { paddingBottom: 12 } : undefined}>{title && <h2>{title}</h2>}{actions && <div className="actions no-print">{actions}</div>}</div>}
      {flush ? children : <div className="panel-body">{children}</div>}
    </section>
  );
}

// Status is never colour alone: every badge carries an icon and a word.
const STATUS: Record<string, { tone: string; icon: typeof CheckCircle2; label: string }> = {
  normal: { tone: 'good', icon: CheckCircle2, label: 'Within limits' },
  warning: { tone: 'warn', icon: AlertTriangle, label: 'Warning' },
  critical: { tone: 'crit', icon: OctagonAlert, label: 'Critical' },
  offline: { tone: '', icon: WifiOff, label: 'Offline' },
  no_data: { tone: '', icon: CircleSlash, label: 'No data yet' },
  open: { tone: 'crit', icon: OctagonAlert, label: 'Not acknowledged' },
  acknowledged: { tone: 'warn', icon: AlertTriangle, label: 'Acknowledged' },
  resolved: { tone: 'good', icon: CheckCircle2, label: 'Resolved' },
  online: { tone: 'good', icon: CheckCircle2, label: 'Online' },
};
export function StatusBadge({ status }: { status: string }) {
  const { t } = useI18n();
  const s = STATUS[status] ?? { tone: 'plain', icon: CircleSlash, label: status };
  const Icon = s.icon;
  return <span className={`badge ${s.tone}`}><Icon size={14} aria-hidden />{t(s.label)}</span>;
}
export function SeverityIcon({ severity, resolved }: { severity: string; resolved?: boolean }) {
  const tone = resolved ? 'good' : severity === 'critical' ? 'crit' : 'warn';
  const Icon = resolved ? CheckCircle2 : severity === 'critical' ? OctagonAlert : AlertTriangle;
  return <span className={`sev-icon ${tone}`}><Icon size={18} aria-hidden /></span>;
}

/**
 * The range band: where a reading sits relative to its acceptable (green), warning (amber) and
 * critical (red) zones. Zones are also conveyed in text by the level badge beside each reading.
 */
export function RangeBar({ value, limits, ticks = false }: { value: number | null; limits: Limits | null | undefined; ticks?: boolean }) {
  const { num } = useI18n();
  if (!limits || value === null) return <div className="range"><div className="range-track" /></div>;
  const pts = [limits.critMin, limits.warnMin, limits.warnMax, limits.critMax, value].filter((v): v is number => v !== null);
  const lo0 = Math.min(...pts), hi0 = Math.max(...pts);
  const pad = Math.max((hi0 - lo0) * 0.18, Math.abs(hi0) * 0.02, 0.5);
  const lo = lo0 - pad, hi = hi0 + pad;
  const x = (v: number) => ((Math.min(hi, Math.max(lo, v)) - lo) / (hi - lo)) * 100;
  const okFrom = limits.warnMin ?? limits.critMin ?? lo, okTo = limits.warnMax ?? limits.critMax ?? hi;
  const zones: Array<{ cls: string; from: number; to: number }> = [{ cls: 'ok', from: okFrom, to: okTo }];
  if (limits.warnMin !== null) zones.push({ cls: 'warn', from: limits.critMin ?? lo, to: limits.warnMin });
  if (limits.warnMax !== null) zones.push({ cls: 'warn', from: limits.warnMax, to: limits.critMax ?? hi });
  if (limits.critMin !== null) zones.push({ cls: 'crit', from: lo, to: limits.critMin });
  if (limits.critMax !== null) zones.push({ cls: 'crit', from: limits.critMax, to: hi });
  const d = Math.abs(hi0) < 20 && hi0 - lo0 < 10 ? 1 : 0;
  return (
    <div className="range" aria-hidden>
      <div className="range-track">
        {zones.map((z, i) => <span key={i} className={`range-zone ${z.cls}`} style={{ left: `${x(z.from)}%`, width: `${Math.max(0, x(z.to) - x(z.from))}%` }} />)}
      </div>
      <div className="range-marker-wrap"><span className="range-marker" style={{ left: `${x(value)}%` }} /></div>
      {ticks && <div className="range-ticks"><span>{num(okFrom, d)}</span><span>{num(okTo, d)}</span></div>}
    </div>
  );
}

export function Modal({ title, onClose, children, footer, onSubmit }: {
  title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; onSubmit?: (e: FormEvent) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const { t } = useI18n();
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    return () => { if (d.open) d.close(); };
  }, []);
  const body = (
    <>
      <div className="modal-head"><h2>{title}</h2><button type="button" className="btn ghost icon" onClick={onClose} aria-label={t('Close')}><X size={20} /></button></div>
      <div className="modal-body">{children}</div>
      {footer && <div className="modal-foot">{footer}</div>}
    </>
  );
  return (
    <dialog ref={ref} className="modal" onCancel={(e) => { e.preventDefault(); onClose(); }} onClick={(e) => { if (e.target === ref.current) onClose(); }}>
      {onSubmit ? <form onSubmit={onSubmit} noValidate>{body}</form> : body}
    </dialog>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return <label className="field"><span>{label}</span>{children}{hint && <small>{hint}</small>}{error && <span className="error-text" role="alert">{error}</span>}</label>;
}

/** Runs an async action with a busy flag, a success toast and field-level error mapping. */
export function useAction() {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | null>(null);
  async function run<T>(fn: () => Promise<T>, success?: string): Promise<T | undefined> {
    setBusy(true); setFieldErrors({}); setFormError(null);
    try {
      const out = await fn();
      if (success) toast.ok(success);
      return out;
    } catch (e) {
      const err = e as ApiError;
      if (err.details?.length) setFieldErrors(Object.fromEntries(err.details.map((d) => [d.path, d.message])));
      setFormError(err.message);
      return undefined;
    } finally {
      setBusy(false);
    }
  }
  return { busy, run, fieldErrors, formError };
}

export function FormError({ message }: { message: string | null }) {
  return message ? <div className="notice crit" role="alert"><OctagonAlert size={18} /><div>{message}</div></div> : null;
}

export function Tabs<T extends string>({ value, onChange, items }: { value: T; onChange: (v: T) => void; items: Array<{ id: T; label: string }> }) {
  return (
    <div className="tabs no-print" role="tablist">
      {items.map((i) => <button key={i.id} role="tab" type="button" aria-selected={value === i.id} onClick={() => onChange(i.id)}>{i.label}</button>)}
    </div>
  );
}
export function Segmented<T extends string>({ value, onChange, items, label }: { value: T; onChange: (v: T) => void; items: Array<{ id: T; label: string }>; label: string }) {
  return (
    <div className="seg" role="group" aria-label={label}>
      {items.map((i) => <button key={i.id} type="button" aria-pressed={value === i.id} onClick={() => onChange(i.id)}>{i.label}</button>)}
    </div>
  );
}

export const numOrNull = (v: string): number | null => (v.trim() === '' || Number.isNaN(Number(v)) ? null : Number(v));
