import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n, type Limits } from './lib';

/** Hand-built SVG charts: thin marks, recessive grid, crosshair tooltip, legend, table view. */
export interface Series { id: string; label: string; color: string; points: Array<{ t: string; avg: number | null; min?: number | null; max?: number | null }> }

function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(640);
  useEffect(() => {
    if (!ref.current) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(280, Math.round(e.contentRect.width))));
    ro.observe(ref.current);
    return () => ro.disconnect();
  }, []);
  return [ref, width] as const;
}

function niceTicks(lo: number, hi: number, count = 4): number[] {
  if (lo === hi) { lo -= 1; hi += 1; }
  const raw = (hi - lo) / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw;
  const out: number[] = [];
  for (let v = Math.floor(lo / step) * step; v <= hi + step * 0.5; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

export function LineChart({ series, unit, decimals = 1, limits, height = 260, showBand = true }: {
  series: Series[]; unit: string; decimals?: number; limits?: Limits | null; height?: number; showBand?: boolean;
}) {
  const { num, time, date, dateTime, t } = useI18n();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  const [table, setTable] = useState(false);
  const m = { top: 12, right: 14, bottom: 26, left: 44 };

  const model = useMemo(() => {
    const times = new Set<number>();
    let lo = Infinity, hi = -Infinity;
    for (const s of series) for (const p of s.points) {
      times.add(new Date(p.t).getTime());
      const single = series.length === 1 && showBand;
      for (const v of [p.avg, single ? p.min : null, single ? p.max : null]) if (v != null) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
    // Keep the limits in view when they are near the data, so excursions are read against them.
    if (limits && Number.isFinite(lo)) {
      const span = Math.max(hi - lo, 1);
      for (const v of [limits.warnMin, limits.warnMax]) if (v != null && v > lo - span && v < hi + span) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
    const xs = [...times].sort((a, b) => a - b);
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    const ticks = niceTicks(lo, hi);
    return { xs, ticks, y0: ticks[0], y1: ticks[ticks.length - 1], t0: xs[0] ?? 0, t1: xs[xs.length - 1] ?? 1 };
  }, [series, limits, showBand]);

  const iw = width - m.left - m.right, ih = height - m.top - m.bottom;
  const x = (ts: number) => m.left + (model.t1 === model.t0 ? iw / 2 : ((ts - model.t0) / (model.t1 - model.t0)) * iw);
  const y = (v: number) => m.top + ih - ((v - model.y0) / (model.y1 - model.y0)) * ih;
  const spanDays = (model.t1 - model.t0) / 86400_000;
  const xTicks = useMemo(() => {
    const n = Math.max(2, Math.min(7, Math.floor(iw / 90)));
    return Array.from({ length: n }, (_, i) => model.t0 + ((model.t1 - model.t0) * i) / (n - 1));
  }, [model.t0, model.t1, iw]);

  if (model.xs.length === 0) return <div className="empty">{t('No measurements in this period.')}</div>;

  const path = (s: Series) => {
    let d = '', pen = false;
    for (const p of s.points) {
      if (p.avg == null) { pen = false; continue; }
      d += `${pen ? 'L' : 'M'}${x(new Date(p.t).getTime()).toFixed(1)},${y(p.avg).toFixed(1)}`;
      pen = true;
    }
    return d;
  };
  const band = (s: Series) => {
    const pts = s.points.filter((p) => p.min != null && p.max != null);
    if (pts.length < 2) return '';
    return `M${pts.map((p) => `${x(new Date(p.t).getTime()).toFixed(1)},${y(p.max!).toFixed(1)}`).join('L')}L${[...pts].reverse().map((p) => `${x(new Date(p.t).getTime()).toFixed(1)},${y(p.min!).toFixed(1)}`).join('L')}Z`;
  };
  const hoverT = hover === null ? null : model.xs[hover];
  const valuesAt = (ts: number) => series.map((s) => ({ s, p: s.points.find((p) => new Date(p.t).getTime() === ts) }));
  const onMove = (clientX: number, target: SVGSVGElement) => {
    const rect = target.getBoundingClientRect();
    const px = ((clientX - rect.left) / rect.width) * width;
    let best = 0, bd = Infinity;
    model.xs.forEach((ts, i) => { const d = Math.abs(x(ts) - px); if (d < bd) { bd = d; best = i; } });
    setHover(best);
  };
  const fmtTick = (ts: number) => (spanDays > 2 ? date(new Date(ts)) : time(new Date(ts)));
  const tipLeft = hoverT === null ? 0 : Math.min(Math.max(x(hoverT) + 12, 0), width - 180);

  return (
    <div>
      <div className="row no-print" style={{ justifyContent: 'flex-end', marginBottom: 4 }}>
        <button type="button" className="btn ghost sm" onClick={() => setTable((v) => !v)}>{table ? t('Show chart') : t('Show as table')}</button>
      </div>
      {table ? (
        <div className="table-wrap" style={{ maxHeight: 320, overflowY: 'auto' }}>
          <table className="table">
            <thead><tr><th>{t('Time')}</th>{series.map((s) => <th key={s.id} className="n">{s.label} ({unit})</th>)}</tr></thead>
            <tbody>{model.xs.map((ts) => (
              <tr key={ts}><td>{dateTime(new Date(ts))}</td>{valuesAt(ts).map(({ s, p }) => <td key={s.id} className="n num">{num(p?.avg ?? null, decimals)}</td>)}</tr>
            ))}</tbody>
          </table>
        </div>
      ) : (
        <div className="chart" ref={ref}>
          <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${t('Chart')}: ${series.map((s) => s.label).join(', ')}`}
               onPointerMove={(e) => onMove(e.clientX, e.currentTarget)} onPointerLeave={() => setHover(null)} style={{ touchAction: 'pan-y' }}>
            {limits && [['warnMin', 'warn'], ['warnMax', 'warn'], ['critMin', 'crit'], ['critMax', 'crit']].map(([k, tone]) => {
              const v = (limits as any)[k] as number | null;
              if (v == null || v < model.y0 || v > model.y1) return null;
              return <g key={k}><line x1={m.left} x2={width - m.right} y1={y(v)} y2={y(v)} stroke={tone === 'crit' ? 'var(--crit-mark)' : 'var(--warn-mark)'} strokeWidth={1.5} strokeDasharray="5 4" />
                <text x={width - m.right} y={y(v) - 4} textAnchor="end">{num(v, decimals)} {unit}</text></g>;
            })}
            {model.ticks.map((v) => <g key={v}><line x1={m.left} x2={width - m.right} y1={y(v)} y2={y(v)} stroke="var(--grid)" /><text x={m.left - 8} y={y(v) + 4} textAnchor="end">{num(v, model.ticks[1] - model.ticks[0] < 1 ? 1 : 0)}</text></g>)}
            {xTicks.map((ts, i) => <text key={i} x={x(ts)} y={height - 6} textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}>{fmtTick(ts)}</text>)}
            <line x1={m.left} x2={width - m.right} y1={m.top + ih} y2={m.top + ih} stroke="var(--axis)" />
            {series.length === 1 && showBand && <path d={band(series[0])} fill={series[0].color} opacity={0.14} />}
            {series.map((s) => <path key={s.id} d={path(s)} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />)}
            {hoverT !== null && <>
              <line x1={x(hoverT)} x2={x(hoverT)} y1={m.top} y2={m.top + ih} stroke="var(--axis)" />
              {valuesAt(hoverT).map(({ s, p }) => p?.avg != null && <circle key={s.id} cx={x(hoverT)} cy={y(p.avg)} r={4.5} fill={s.color} stroke="var(--surface)" strokeWidth={2} />)}
            </>}
          </svg>
          {hoverT !== null && (
            <div className="chart-tip" style={{ left: tipLeft }}>
              <div className="muted" style={{ marginBottom: 4 }}>{dateTime(new Date(hoverT))}</div>
              {valuesAt(hoverT).map(({ s, p }) => (
                <div className="k" key={s.id}><span className="row" style={{ gap: 6, flexWrap: 'nowrap' }}><i className="swatch" style={{ background: s.color }} />{s.label}</span><b className="num">{num(p?.avg ?? null, decimals)} {unit}</b></div>
              ))}
              {series.length === 1 && valuesAt(hoverT)[0].p?.min != null && (
                <div className="muted small num">{t('Range')}: {num(valuesAt(hoverT)[0].p!.min!, decimals)} – {num(valuesAt(hoverT)[0].p!.max!, decimals)}</div>
              )}
            </div>
          )}
        </div>
      )}
      {series.length > 1 && !table && <div className="legend">{series.map((s) => <span key={s.id}><i className="swatch" style={{ background: s.color }} />{s.label}</span>)}</div>}
    </div>
  );
}

/** Stacked daily bars for alert counts. Uses the reserved status colours, with a legend and hover values. */
export function AlertBars({ data, height = 200 }: { data: Array<{ day: string; critical: number; warning: number }>; height?: number }) {
  const { t, date, num } = useI18n();
  const [ref, width] = useWidth<HTMLDivElement>();
  const [hover, setHover] = useState<number | null>(null);
  if (data.length === 0) return <div className="empty">{t('No alerts in this period.')}</div>;
  const m = { top: 10, right: 10, bottom: 24, left: 32 };
  const iw = width - m.left - m.right, ih = height - m.top - m.bottom;
  const max = Math.max(1, ...data.map((d) => d.critical + d.warning));
  const ticks = niceTicks(0, max, 3).filter((v) => Number.isInteger(v));
  const top = ticks[ticks.length - 1] || max;
  const slot = iw / data.length;
  const bw = Math.min(24, Math.max(4, slot - 4));
  const y = (v: number) => m.top + ih - (v / top) * ih;
  const every = Math.ceil(data.length / Math.max(2, Math.floor(iw / 70)));
  return (
    <div>
      <div className="chart" ref={ref}>
        <svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={t('Alerts per day')} onPointerLeave={() => setHover(null)}>
          {ticks.map((v) => <g key={v}><line x1={m.left} x2={width - m.right} y1={y(v)} y2={y(v)} stroke="var(--grid)" /><text x={m.left - 6} y={y(v) + 4} textAnchor="end">{v}</text></g>)}
          {data.map((d, i) => {
            const cx = m.left + slot * i + slot / 2;
            const hw = y(0) - y(d.warning), hc = y(0) - y(d.critical);
            return (
              <g key={d.day} onPointerEnter={() => setHover(i)}>
                <rect x={m.left + slot * i} y={m.top} width={slot} height={ih} fill="transparent" />
                {d.warning > 0 && <rect x={cx - bw / 2} y={y(d.warning)} width={bw} height={hw} rx={3} fill="var(--warn-mark)" />}
                {d.critical > 0 && <rect x={cx - bw / 2} y={y(d.warning + d.critical) - (d.warning > 0 ? 2 : 0)} width={bw} height={hc} rx={3} fill="var(--crit-mark)" />}
                {i % every === 0 && <text x={cx} y={height - 6} textAnchor="middle">{date(d.day)}</text>}
              </g>
            );
          })}
          <line x1={m.left} x2={width - m.right} y1={y(0)} y2={y(0)} stroke="var(--axis)" />
        </svg>
        {hover !== null && (
          <div className="chart-tip" style={{ left: Math.min(Math.max(m.left + slot * hover, 0), width - 170) }}>
            <div className="muted" style={{ marginBottom: 4 }}>{date(data[hover].day)}</div>
            <div className="k"><span>{t('Critical')}</span><b className="num">{num(data[hover].critical, 0)}</b></div>
            <div className="k"><span>{t('Warning')}</span><b className="num">{num(data[hover].warning, 0)}</b></div>
          </div>
        )}
      </div>
      <div className="legend"><span><i className="swatch" style={{ background: 'var(--crit-mark)' }} />{t('Critical')}</span><span><i className="swatch" style={{ background: 'var(--warn-mark)' }} />{t('Warning')}</span></div>
    </div>
  );
}
