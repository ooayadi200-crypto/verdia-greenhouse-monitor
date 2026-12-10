import { useMemo, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { Archive, ArchiveRestore, Pencil, Plus } from 'lucide-react';
import { api, levelTone, useFetch, useI18n, useLiveRefresh, useMetricName, useMetrics, useSession } from '../lib';
import { Empty, Field, FormError, Loadable, Modal, numOrNull, PageHead, Panel, Segmented, StatusBadge, useAction } from '../ui';

const TIMEZONES: string[] = (Intl as any).supportedValuesOf ? (Intl as any).supportedValuesOf('timeZone') : ['UTC'];

export function FarmForm({ farm, onClose, onSaved }: { farm?: any; onClose: () => void; onSaved: () => void }) {
  const { t } = useI18n();
  const { busy, run, formError, fieldErrors } = useAction();
  const [f, setF] = useState({
    name: farm?.name ?? '', location: farm?.location ?? '', latitude: farm?.latitude?.toString() ?? '', longitude: farm?.longitude?.toString() ?? '',
    timezone: farm?.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC', notes: farm?.notes ?? '',
  });
  const set = (k: keyof typeof f) => (e: any) => setF({ ...f, [k]: e.target.value });
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ...f, latitude: numOrNull(f.latitude), longitude: numOrNull(f.longitude) };
    const ok = await run(() => api(farm ? `/farms/${farm.id}` : '/farms', { method: farm ? 'PATCH' : 'POST', body }), t('Farm saved'));
    if (ok) { onSaved(); onClose(); }
  };
  return (
    <Modal title={farm ? t('Edit farm') : t('Add a farm')} onClose={onClose} onSubmit={submit}
      footer={<><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy}>{t('Save farm')}</button></>}>
      <FormError message={formError} />
      <Field label={t('Farm name')} error={fieldErrors.name}><input className="input" required value={f.name} onChange={set('name')} /></Field>
      <Field label={t('Location')} hint={t('Town or address, to help your team recognise it.')}><input className="input" value={f.location} onChange={set('location')} /></Field>
      <div className="form-grid">
        <Field label={t('Latitude')} error={fieldErrors.latitude}><input className="input" inputMode="decimal" value={f.latitude} onChange={set('latitude')} /></Field>
        <Field label={t('Longitude')} error={fieldErrors.longitude}><input className="input" inputMode="decimal" value={f.longitude} onChange={set('longitude')} /></Field>
      </div>
      <Field label={t('Time zone')} hint={t('Used for day and night limits and for daily reports.')} error={fieldErrors.timezone}>
        <select className="input" value={f.timezone} onChange={set('timezone')}>{TIMEZONES.map((z) => <option key={z}>{z}</option>)}</select>
      </Field>
      <Field label={t('Notes')}><textarea className="input" value={f.notes} onChange={set('notes')} /></Field>
    </Modal>
  );
}

export function GreenhouseForm({ greenhouse, farms, farmId, onClose, onSaved }: { greenhouse?: any; farms: any[]; farmId?: string; onClose: () => void; onSaved: () => void }) {
  const { t } = useI18n();
  const crops = useFetch<{ crops: any[] }>('/crops');
  const { busy, run, formError, fieldErrors } = useAction();
  const g = greenhouse;
  const [f, setF] = useState({
    farmId: g?.farm_id ?? farmId ?? farms[0]?.id ?? '', name: g?.name ?? '', location: g?.location ?? '',
    lengthM: g?.length_m?.toString() ?? '', widthM: g?.width_m?.toString() ?? '', heightM: g?.height_m?.toString() ?? '',
    cropId: g?.crop_id ?? '', growthStage: g?.growth_stage ?? '', dayStart: (g?.day_start ?? '06:00').slice(0, 5), dayEnd: (g?.day_end ?? '20:00').slice(0, 5), notes: g?.notes ?? '',
  });
  const set = (k: keyof typeof f) => (e: any) => setF({ ...f, [k]: e.target.value });
  const stages: string[] = crops.data?.crops.find((c) => c.id === f.cropId)?.growth_stages ?? [];
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { ...f, lengthM: numOrNull(f.lengthM), widthM: numOrNull(f.widthM), heightM: numOrNull(f.heightM), cropId: f.cropId || null, growthStage: f.growthStage || null };
    const ok = await run(() => api(g ? `/greenhouses/${g.id}` : '/greenhouses', { method: g ? 'PATCH' : 'POST', body }), t('Greenhouse saved'));
    if (ok) { onSaved(); onClose(); }
  };
  return (
    <Modal title={g ? t('Edit greenhouse') : t('Add a greenhouse')} onClose={onClose} onSubmit={submit}
      footer={<><button type="button" className="btn" onClick={onClose}>{t('Cancel')}</button><button className="btn primary" disabled={busy}>{t('Save greenhouse')}</button></>}>
      <FormError message={formError} />
      <div className="form-grid">
        <Field label={t('Farm')}><select className="input" value={f.farmId} onChange={set('farmId')}>{farms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
        <Field label={t('Greenhouse name')} error={fieldErrors.name}><input className="input" required value={f.name} onChange={set('name')} /></Field>
      </div>
      <Field label={t('Location on the farm')}><input className="input" value={f.location} onChange={set('location')} /></Field>
      <div className="form-grid">
        <Field label={t('Length (m)')} error={fieldErrors.lengthM}><input className="input" inputMode="decimal" value={f.lengthM} onChange={set('lengthM')} /></Field>
        <Field label={t('Width (m)')} error={fieldErrors.widthM}><input className="input" inputMode="decimal" value={f.widthM} onChange={set('widthM')} /></Field>
        <Field label={t('Height (m)')} error={fieldErrors.heightM}><input className="input" inputMode="decimal" value={f.heightM} onChange={set('heightM')} /></Field>
      </div>
      <div className="form-grid">
        <Field label={t('Crop')}><select className="input" value={f.cropId} onChange={(e) => setF({ ...f, cropId: e.target.value, growthStage: '' })}>
          <option value="">{t('Not set')}</option>{crops.data?.crops.map((c) => <option key={c.id} value={c.id}>{t(c.name)}</option>)}</select></Field>
        <Field label={t('Growth stage')} hint={t('Limits can be set per growth stage.')}><select className="input" value={f.growthStage} onChange={set('growthStage')}>
          <option value="">{t('Not set')}</option>{stages.map((s) => <option key={s} value={s}>{t(s)}</option>)}</select></Field>
      </div>
      <div className="form-grid">
        <Field label={t('Day starts at')}><input className="input" type="time" value={f.dayStart} onChange={set('dayStart')} /></Field>
        <Field label={t('Day ends at')}><input className="input" type="time" value={f.dayEnd} onChange={set('dayEnd')} /></Field>
      </div>
      <Field label={t('Notes')}><textarea className="input" value={f.notes} onChange={set('notes')} /></Field>
    </Modal>
  );
}

export function Greenhouses() {
  const { t, num, ago } = useI18n();
  const { can } = useSession();
  const metrics = useMetrics();
  const metricName = useMetricName();
  const [archived, setArchived] = useState(false);
  const [view, setView] = useState<'list' | 'compare'>('list');
  const farms = useFetch<{ farms: any[] }>(`/farms?includeArchived=${archived}`);
  const ghs = useFetch<{ greenhouses: any[] }>(`/greenhouses?includeArchived=${archived}`);
  useLiveRefresh(['measurement', 'alert', 'device'], ghs.reload, 5000);
  const [farmModal, setFarmModal] = useState<any | null>(null);
  const [ghModal, setGhModal] = useState<any | null>(null);
  const reload = () => { farms.reload(); ghs.reload(); };
  const act = useAction();
  const toggleFarm = (f: any) => act.run(() => api(`/farms/${f.id}/${f.archived_at ? 'restore' : 'archive'}`, { body: {} }), f.archived_at ? t('Farm restored') : t('Farm archived')).then(reload);

  const all = ghs.data?.greenhouses ?? [];
  const columns = useMemo(() => {
    const present = new Set<string>();
    for (const g of all) for (const r of g.readings) present.add(r.metric);
    return Object.values(metrics).filter((m) => present.has(m.key) && !m.is_diagnostic);
  }, [all, metrics]);

  return (
    <>
      <PageHead title={t('Greenhouses')} sub={t('Your farms and the greenhouses on each of them.')}>
        <Segmented label={t('View')} value={view} onChange={setView} items={[{ id: 'list', label: t('By farm') }, { id: 'compare', label: t('Compare') }]} />
        {can('farms.manage') && <button className="btn" onClick={() => setFarmModal({})}><Plus size={18} />{t('Add a farm')}</button>}
        {can('greenhouses.manage') && !!farms.data?.farms.length && <button className="btn primary" onClick={() => setGhModal({})}><Plus size={18} />{t('Add a greenhouse')}</button>}
      </PageHead>
      <label className="check no-print" style={{ marginBottom: 12 }}><input type="checkbox" checked={archived} onChange={(e) => setArchived(e.target.checked)} />{t('Show archived')}</label>
      <Loadable loading={farms.loading || ghs.loading} error={farms.error ?? ghs.error}>
        {farms.data?.farms.length === 0 && <Panel><Empty title={t('No farms yet')} action={can('farms.manage') && <button className="btn primary" onClick={() => setFarmModal({})}>{t('Add a farm')}</button>}>
          {t('Create a farm, add its greenhouses, then register a sensor node to see live readings here.')}</Empty></Panel>}
        {view === 'compare' ? (
          <Panel title={t('Latest conditions side by side')} flush>
            <div className="table-wrap">
              <table className="table">
                <thead><tr><th>{t('Greenhouse')}</th><th>{t('Status')}</th>{columns.map((m) => <th key={m.key} className="n">{metricName(m.key)} ({m.unit})</th>)}<th>{t('Last data')}</th></tr></thead>
                <tbody>{all.filter((g) => !g.archived_at).map((g) => (
                  <tr key={g.id}>
                    <td><Link to={`/greenhouses/${g.id}`} style={{ fontWeight: 550 }}>{g.name}</Link><div className="muted small">{g.farm_name}</div></td>
                    <td><StatusBadge status={g.status} /></td>
                    {columns.map((m) => {
                      const r = g.readings.find((x: any) => x.metric === m.key);
                      const tone = levelTone(r?.level);
                      // A blank cell means "no such sensor here", which is different from a zero reading.
                      return <td key={m.key} className="n num" style={r && tone !== 'good' ? { color: `var(--${tone})`, fontWeight: 650 } : undefined}>{r ? num(r.value, m.decimals) : ''}</td>;
                    })}
                    <td className="muted small">{ago(g.last_data_at)}</td>
                  </tr>
                ))}</tbody>
              </table>
            </div>
          </Panel>
        ) : (
          <div className="stack">
            {farms.data?.farms.map((f) => {
              const list = all.filter((g) => g.farm_id === f.id);
              return (
                <Panel key={f.id} flush title={f.name} actions={<>
                  {f.archived_at && <span className="badge plain">{t('Archived')}</span>}
                  <span className="muted small">{[f.location, f.timezone].filter(Boolean).join(', ')}</span>
                  {can('farms.manage') && <>
                    <button className="btn ghost sm" onClick={() => setFarmModal(f)}><Pencil size={16} />{t('Edit')}</button>
                    <button className="btn ghost sm" disabled={act.busy} onClick={() => toggleFarm(f)}>{f.archived_at ? <ArchiveRestore size={16} /> : <Archive size={16} />}{f.archived_at ? t('Restore') : t('Archive')}</button>
                  </>}
                  {can('greenhouses.manage') && !f.archived_at && <button className="btn sm" onClick={() => setGhModal({ farmId: f.id })}><Plus size={16} />{t('Greenhouse')}</button>}
                </>}>
                  {list.length === 0 ? <Empty title={t('No greenhouses on this farm yet')} /> : list.map((g) => (
                    <Link key={g.id} to={`/greenhouses/${g.id}`} className="list-item">
                      <div className="grow">
                        <div style={{ fontWeight: 600 }}>{g.name} {g.archived_at && <span className="badge plain">{t('Archived')}</span>}</div>
                        <div className="muted small">
                          {[g.crop_name ? `${t(g.crop_name)}${g.growth_stage ? ` (${t(g.growth_stage)})` : ''}` : null,
                            g.length_m && g.width_m ? `${num(g.length_m * g.width_m, 0)} m²` : null,
                            t('{n} sensor nodes', { n: g.devices }), g.last_data_at ? t('data {when}', { when: ago(g.last_data_at) }) : null].filter(Boolean).join(', ')}
                        </div>
                      </div>
                      <StatusBadge status={g.status} />
                    </Link>
                  ))}
                </Panel>
              );
            })}
          </div>
        )}
      </Loadable>
      {farmModal && <FarmForm farm={farmModal.id ? farmModal : undefined} onClose={() => setFarmModal(null)} onSaved={reload} />}
      {ghModal && <GreenhouseForm farms={(farms.data?.farms ?? []).filter((f) => !f.archived_at)} farmId={ghModal.farmId} onClose={() => setGhModal(null)} onSaved={reload} />}
    </>
  );
}
