import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { useBlocker } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Plus, Search, Trash2, TriangleAlert } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import type { ArtistSummary, BookingSummary } from '@/lib/types';
import { Button, Card, InfoTip, Field, Input, Select, Textarea, confirmDialog, cx } from '@/components/ui';
import { CITIES, QueryState } from '@/components/b2b/common';
import { PosterField } from '@/components/b2b/PosterField';
import { useDict } from '@/lib/i18n';
import { isGoogleMapsUrl, isoToWib, mapServerErrors, validateEvent, wibToIso, type ErrorCode, type EventDraft, type TicketDraft } from '@/lib/eventForm';
import { Img } from '@/components/ui/Img';

export interface EventValues extends EventDraft {
  booking_id: string;
  description: string;
  rules: string;
}
/** Muatan siap kirim: waktu sudah ISO UTC (dari input WIB), string kosong = tidak diisi. */
export interface EventPayload {
  values: EventValues;
  starts_at: string;
  ends_at: string;
  tickets: (Omit<TicketDraft, 'sale_starts_at' | 'sale_ends_at'> & { sale_starts_at?: string; sale_ends_at?: string })[];
  artistsChanged: boolean;
}
export interface ExistingTicket {
  id: string;
  name: string;
  price: number;
  quota: number;
  remaining: number;
}

export const emptyTicket = (over: Partial<TicketDraft> = {}): TicketDraft => ({ name: '', price: 0, quota: 100, max_per_account: 4, sale_starts_at: '', sale_ends_at: '', presale: false, ...over });
export const toValues = (e: { title: string; description?: string | null; city: string; venue_name: string; venue_address?: string | null; maps_url?: string | null; starts_at: string; ends_at: string; poster_url?: string | null; rules?: string | null; booking_id?: string | null }, artist_ids: string[]): EventValues => ({
  booking_id: e.booking_id ?? '',
  title: e.title,
  description: e.description ?? '',
  city: e.city,
  venue_name: e.venue_name,
  venue_address: e.venue_address ?? '',
  maps_url: e.maps_url ?? '',
  starts_at: isoToWib(e.starts_at),
  ends_at: isoToWib(e.ends_at),
  poster_url: e.poster_url ?? '',
  rules: e.rules ?? '',
  artist_ids,
});

/** Pengaman navigasi: tutup tab (beforeunload) + pindah rute internal (konfirmasi dialog RAVE). */
function useUnsavedGuard(active: boolean, copy: { title: string; body: string; stay: string; discard: string }) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => active && currentLocation.pathname !== nextLocation.pathname);
  useEffect(() => {
    if (blocker.state !== 'blocked') return;
    void confirmDialog({ title: copy.title, body: copy.body, confirmLabel: copy.discard, cancelLabel: copy.stay, danger: true }).then((ok) => (ok ? blocker.proceed() : blocker.reset()));
  }, [blocker]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!active) return;
    const h = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [active]);
}

/** Konfirmasi buang perubahan (untuk tombol Batal / tutup modal). Resolve true bila boleh keluar. */
export function useConfirmDiscard() {
  const c = useDict('b2b').promotor.eventForm.leave;
  return useCallback(() => confirmDialog({ title: c.title, body: c.body, confirmLabel: c.discard, cancelLabel: c.stay, danger: true }), [c]);
}

/** `hint` = catatan inline (mis. terkunci); `tip` = keterangan bagian sebagai popup ⓘ di samping judul. */
function Section({ title, children, hint, tip }: { title: string; children: ReactNode; hint?: string; tip?: string }) {
  return (
    <Card title={tip ? <span className="inline-flex items-center gap-1.5">{title}<InfoTip label={title}>{tip}</InfoTip></span> : title}>
      {hint && <p className="mb-4 text-xs text-b2b-muted">{hint}</p>}
      {children}
    </Card>
  );
}

/**
 * Formulir event bersama untuk "Event baru" & "Ubah event" (satu set field, validasi & galat server yang sama).
 * Semua waktu = WIB. Mode edit: kategori tiket ditampilkan baca-saja.
 */
export function EventForm({
  mode,
  orgId,
  initial,
  initialTickets,
  existingTickets,
  pendingArtistIds,
  bookings,
  onPickBooking,
  submitLabel,
  notice,
  extra,
  onSubmit,
  onCancel,
  onDirtyChange,
}: {
  mode: 'create' | 'edit';
  orgId: string;
  initial: EventValues;
  initialTickets?: TicketDraft[];
  existingTickets?: ExistingTicket[];
  /** Artis line-up yang masih menunggu persetujuan (tetap tercentang). */
  pendingArtistIds?: string[];
  bookings?: BookingSummary[];
  onPickBooking?: (b: BookingSummary) => Partial<EventValues>;
  submitLabel: string;
  notice?: ReactNode;
  extra?: ReactNode;
  onSubmit: (p: EventPayload) => Promise<void>;
  onCancel: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const d = useDict('b2b').promotor;
  const t = d.eventForm;
  const te = d.events;
  const tn = d.newEvent;
  const uid = useId();
  const create = mode === 'create';
  const [f, setF] = useState<EventValues>(initial);
  const [types, setTypes] = useState<TicketDraft[]>(initialTickets ?? []);
  const [busy, setBusy] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [server, setServer] = useState<{ fields: Record<string, string>; general: string | null }>({ fields: {}, general: null });
  const [q, setQ] = useState('');
  const snapshot = useRef(JSON.stringify({ initial, initialTickets: initialTickets ?? [] }));
  const saved = useRef(false);
  const summaryRef = useRef<HTMLDivElement>(null);

  const dirty = !saved.current && JSON.stringify({ initial: f, initialTickets: types }) !== snapshot.current;
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  useUnsavedGuard(dirty && !busy, t.leave);

  const artists = useQuery({ queryKey: ['catalog-artists'], queryFn: () => api<{ data: ArtistSummary[] }>('/v1/catalog/artists'), staleTime: 5 * 60_000 });
  const initialArtists = useRef(initial.artist_ids);

  const clientErrors = useMemo(() => validateEvent(f, create ? types : null, { requireAddress: create, requireArtist: create }), [f, types, create]);
  const clientMsg = (path: string) => (clientErrors[path] ? (t.errors as Record<ErrorCode, string>)[clientErrors[path]] : undefined);
  const err = (path: string) => (attempted ? clientMsg(path) : undefined) ?? server.fields[path];

  const setField = <K extends keyof EventValues>(k: K, v: EventValues[K]) => {
    setF((x) => ({ ...x, [k]: v }));
    setServer((s) => (s.fields[k] || s.general ? { fields: { ...s.fields, [k]: '' }, general: null } : s));
  };
  const setTT = (i: number, patch: Partial<TicketDraft>) => {
    setTypes((a) => a.map((x, j) => (j === i ? { ...x, ...patch } : x)));
    setServer((s) => {
      const fields = { ...s.fields };
      for (const k of Object.keys(patch)) delete fields[`ticket_types.${i}.${k}`];
      return { fields, general: null };
    });
  };

  const labels: Record<string, string> = {
    title: te.title,
    description: te.description,
    city: te.city,
    venue_name: te.venue,
    venue_address: te.venueAddress,
    maps_url: t.mapsUrl,
    starts_at: te.starts,
    ends_at: te.ends,
    poster_url: te.posterUrl,
    rules: te.rules,
    artist_ids: tn.lineup,
  };
  const ttLabels: Record<string, string> = { name: tn.name, price: t.ticketPrice, quota: tn.quota, max_per_account: tn.maxPerAccount, sale_starts_at: tn.saleStarts, sale_ends_at: tn.saleEnds };
  const labelOf = (path: string) => {
    const m = path.match(/^ticket_types\.(\d+)\.(.+)$/);
    return m ? `${tn.ticketTypes} ${Number(m[1]) + 1} — ${ttLabels[m[2]] ?? m[2]}` : (labels[path] ?? path);
  };
  const allErrors = (() => {
    const out: { path: string; msg: string }[] = [];
    const seen = new Set<string>();
    for (const p of [...(attempted ? Object.keys(clientErrors) : []), ...Object.keys(server.fields)]) {
      const m = err(p);
      if (m && !seen.has(p)) {
        seen.add(p);
        out.push({ path: p, msg: m });
      }
    }
    return out;
  })();

  function focusField(path: string) {
    const el = document.getElementById(`${uid}-${path}`);
    el?.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    el?.focus({ preventScroll: true });
  }

  async function submit(ev: React.FormEvent) {
    ev.preventDefault();
    if (busy || uploading) return;
    setAttempted(true);
    setServer({ fields: {}, general: null });
    if (Object.keys(clientErrors).length) {
      summaryRef.current?.scrollIntoView({ block: 'nearest' });
      return;
    }
    setBusy(true);
    try {
      const a = new Set(initialArtists.current);
      const artistsChanged = f.artist_ids.length !== a.size || f.artist_ids.some((x) => !a.has(x));
      await onSubmit({
        values: f,
        starts_at: wibToIso(f.starts_at)!,
        ends_at: wibToIso(f.ends_at)!,
        tickets: types.map((x) => ({ ...x, sale_starts_at: wibToIso(x.sale_starts_at), sale_ends_at: wibToIso(x.sale_ends_at) })),
        artistsChanged,
      });
      saved.current = true;
    } catch (e) {
      // Satu ringkasan + pesan per field — bukan tumpukan toast.
      const m = mapServerErrors(e);
      setServer(m);
      requestAnimationFrame(() => summaryRef.current?.focus());
    } finally {
      setBusy(false);
    }
  }

  const shownArtists = (artists.data?.data ?? []).filter((a) => !q.trim() || `${a.name} ${a.city}`.toLowerCase().includes(q.trim().toLowerCase()));
  const totalQuota = types.reduce((s, x) => s + (Number.isFinite(x.quota) ? x.quota : 0), 0);
  const startsIso = wibToIso(f.starts_at);
  const cities = [...new Set([f.city, ...CITIES].filter(Boolean))];
  const mapsOk = f.maps_url.trim() !== '' && isGoogleMapsUrl(f.maps_url);
  const pendingSet = new Set(pendingArtistIds ?? []);
  const id = (p: string) => `${uid}-${p}`;
  const summaryRow = (label: string, v: ReactNode) => (
    <div className="flex justify-between gap-3 border-b border-dashed border-b2b-line py-2 text-sm last:border-0">
      <dt className="shrink-0 text-b2b-muted">{label}</dt>
      <dd className="min-w-0 text-right font-semibold break-words">{v}</dd>
    </div>
  );
  const ticketList = create ? types : [];

  return (
    <form onSubmit={submit} noValidate className="grid min-w-0 gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start">
      <div className="min-w-0 space-y-6">
        <div ref={summaryRef} tabIndex={-1} className="outline-none empty:hidden">
          {(allErrors.length > 0 || server.general) && (
            <div role="alert" className="border-2 border-red-500 bg-red-500/10 p-4 text-sm text-red-700">
              <p className="flex items-center gap-2 font-bold">
                <TriangleAlert className="size-4 shrink-0" aria-hidden /> {server.general ? t.errorsGeneral : t.errorsTitle(allErrors.length)}
              </p>
              {server.general && <p className="mt-1">{server.general}</p>}
              {allErrors.length > 0 && (
                <ul className="mt-2 list-disc space-y-1 pl-5">
                  {allErrors.map((x) => (
                    <li key={x.path}>
                      <button type="button" onClick={() => focusField(x.path)} className="min-h-6 text-left underline decoration-dotted underline-offset-2">
                        <strong>{labelOf(x.path)}</strong>: {x.msg}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>

        <Section title={t.sections.basic}>
          <div className="grid gap-4 sm:grid-cols-2">
            {create && bookings && (
              <div className="sm:col-span-2">
                <Field label={tn.linkedBooking} hint={tn.optional}>
                  <Select
                    value={f.booking_id}
                    onChange={(e) => {
                      const b = bookings.find((x) => x.id === e.target.value);
                      setF((x) => (b && onPickBooking ? { ...x, booking_id: b.id, ...onPickBooking(b) } : { ...x, booking_id: '' }));
                    }}
                  >
                    <option value="">{tn.standalone}</option>
                    {bookings.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.artist.name} — {b.event_name} ({fmt.date(b.event_date)})
                      </option>
                    ))}
                  </Select>
                </Field>
              </div>
            )}
            <div className="sm:col-span-2">
              <Field label={te.title} error={err('title')}>
                <Input id={id('title')} required maxLength={140} value={f.title} onChange={(e) => setField('title', e.target.value)} />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label={te.description}>
                <Textarea maxLength={5000} value={f.description} onChange={(e) => setField('description', e.target.value)} />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <Field label={te.rules}>
                <Textarea maxLength={3000} value={f.rules} onChange={(e) => setField('rules', e.target.value)} />
              </Field>
            </div>
          </div>
        </Section>

        <Section title={t.sections.whenWhere} tip={t.tz}>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label={te.starts} error={err('starts_at')}>
              <Input id={id('starts_at')} type="datetime-local" required value={f.starts_at} onChange={(e) => setField('starts_at', e.target.value)} />
            </Field>
            <Field label={te.ends} error={err('ends_at')}>
              <Input id={id('ends_at')} type="datetime-local" required min={f.starts_at || undefined} value={f.ends_at} onChange={(e) => setField('ends_at', e.target.value)} />
            </Field>
            <Field label={te.city} hint={t.cityHint} error={err('city')}>
              <Input id={id('city')} required maxLength={80} list={id('cities')} autoComplete="off" value={f.city} onChange={(e) => setField('city', e.target.value)} />
            </Field>
            <datalist id={id('cities')}>
              {cities.map((c) => (
                <option key={c} value={c} />
              ))}
            </datalist>
            <Field label={te.venue} error={err('venue_name')}>
              <Input id={id('venue_name')} required maxLength={140} value={f.venue_name} onChange={(e) => setField('venue_name', e.target.value)} />
            </Field>
            <div className="sm:col-span-2">
              <Field label={te.venueAddress} error={err('venue_address')}>
                <Input id={id('venue_address')} required={create} maxLength={300} value={f.venue_address} onChange={(e) => setField('venue_address', e.target.value)} />
              </Field>
            </div>
            <div className="sm:col-span-2">
              <div className="flex items-start gap-2">
                <div className="min-w-0 flex-1">
                  <Field label={t.mapsUrl} hint={`${t.mapsHint}. ${t.mapsHelp}`} error={err('maps_url')}>
                    <Input id={id('maps_url')} type="url" inputMode="url" value={f.maps_url} onChange={(e) => setField('maps_url', e.target.value)} placeholder="https://maps.app.goo.gl/…" />
                  </Field>
                </div>
                {mapsOk && (
                  <a href={f.maps_url.trim()} target="_blank" rel="noopener noreferrer" className="rave-btn mt-7 inline-flex min-h-11 shrink-0 items-center gap-1.5 border-2 border-b2b-ink bg-b2b-card px-3 text-sm font-bold text-b2b-ink">
                    <ExternalLink className="size-4" aria-hidden /> {t.mapsTest}
                  </a>
                )}
              </div>
            </div>
          </div>
        </Section>

        <Section title={t.sections.poster}>
          <PosterField value={f.poster_url} onChange={(u) => setField('poster_url', u)} orgId={orgId} error={err('poster_url')} onBusyChange={setUploading} />
        </Section>

        <Section title={t.sections.tickets} hint={create ? undefined : t.ticketsLocked}>
          {!create && (
            <ul className="divide-y divide-dashed divide-b2b-line text-sm">
              {existingTickets?.map((x) => (
                <li key={x.id} className="flex flex-wrap justify-between gap-x-4 py-2">
                  <span className="font-semibold">{x.name}</span>
                  <span className="text-b2b-muted tabular-nums">
                    {fmt.price(x.price)} · {fmt.num(x.quota - x.remaining)}/{fmt.num(x.quota)}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {create && (
            <div className="space-y-3">
              {ticketList.map((tt, i) => {
                const p = `ticket_types.${i}`;
                const priceOk = Number.isInteger(tt.price) && tt.price >= 0;
                return (
                  <div key={i} className="grid gap-x-3 gap-y-2 border border-b2b-line p-3 sm:grid-cols-2 xl:grid-cols-4">
                    <div className="sm:col-span-2 xl:col-span-4">
                      <div className="flex items-end gap-2">
                        <div className="min-w-0 flex-1">
                          <Field label={`${tn.name} ${i + 1}`} error={err(`${p}.name`)}>
                            <Input id={id(`${p}.name`)} maxLength={60} value={tt.name} onChange={(e) => setTT(i, { name: e.target.value })} />
                          </Field>
                        </div>
                        <button type="button" aria-label={`${tn.removeType} ${i + 1}`} onClick={() => setTypes((a) => a.filter((_, j) => j !== i))} className="mb-px grid size-11 shrink-0 place-items-center border border-b2b-line text-b2b-muted hover:text-red-700">
                          <Trash2 className="size-4" />
                        </button>
                      </div>
                    </div>
                    <div>
                      <Field label={t.ticketPrice} error={err(`${p}.price`)}>
                        <Input id={id(`${p}.price`)} type="number" inputMode="numeric" min={0} step={1} value={Number.isFinite(tt.price) ? tt.price : ''} aria-describedby={id(`${p}.price-v`)} onChange={(e) => setTT(i, { price: e.target.value === '' ? NaN : Number(e.target.value) })} />
                      </Field>
                      <p id={id(`${p}.price-v`)} className="mt-1 text-xs text-b2b-muted">
                        {priceOk ? t.pricePreview(fmt.price(tt.price)) : ''}
                      </p>
                    </div>
                    <Field label={tn.quota} hint={t.quotaHint} error={err(`${p}.quota`)}>
                      <Input id={id(`${p}.quota`)} type="number" inputMode="numeric" min={1} step={1} value={Number.isFinite(tt.quota) ? tt.quota : ''} onChange={(e) => setTT(i, { quota: e.target.value === '' ? NaN : Number(e.target.value) })} />
                    </Field>
                    <Field label={tn.maxPerAccount} hint={t.maxHint} error={err(`${p}.max_per_account`)}>
                      <Input id={id(`${p}.max_per_account`)} type="number" inputMode="numeric" min={1} max={20} step={1} value={Number.isFinite(tt.max_per_account) ? tt.max_per_account : ''} onChange={(e) => setTT(i, { max_per_account: e.target.value === '' ? NaN : Number(e.target.value) })} />
                    </Field>
                    <label className="flex min-h-11 items-center gap-2 self-center text-sm">
                      <input type="checkbox" className="size-4" checked={tt.presale} onChange={(e) => setTT(i, { presale: e.target.checked })} /> {tn.presale}
                    </label>
                    <div className="sm:col-span-2 xl:col-span-2">
                      <Field label={tn.saleStarts} hint={tn.saleStartsHint} error={err(`${p}.sale_starts_at`)}>
                        <Input id={id(`${p}.sale_starts_at`)} type="datetime-local" value={tt.sale_starts_at} onChange={(e) => setTT(i, { sale_starts_at: e.target.value })} />
                      </Field>
                    </div>
                    <div className="sm:col-span-2 xl:col-span-2">
                      <Field label={tn.saleEnds} hint={tn.saleEndsHint} error={err(`${p}.sale_ends_at`)}>
                        <Input id={id(`${p}.sale_ends_at`)} type="datetime-local" value={tt.sale_ends_at} min={tt.sale_starts_at || undefined} max={f.starts_at || undefined} onChange={(e) => setTT(i, { sale_ends_at: e.target.value })} />
                      </Field>
                    </div>
                  </div>
                );
              })}
              <button type="button" onClick={() => setTypes((a) => [...a, emptyTicket()])} className="flex min-h-11 items-center gap-1 text-sm font-bold text-b2b-muted hover:text-b2b-ink">
                <Plus className="size-4" /> {tn.addType}
              </button>
            </div>
          )}
        </Section>

        <Section title={t.sections.lineup} tip={tn.lineupHint}>
          <div className="mb-3 flex items-center justify-between gap-3">
            <label className="relative block min-w-0 flex-1">
              <span className="sr-only">{t.lineupSearch}</span>
              <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-b2b-muted" aria-hidden />
              <Input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t.lineupSearchPh} className="pl-9" />
            </label>
            <span className="shrink-0 text-xs font-bold text-b2b-muted" aria-live="polite">
              {t.lineupSelected(f.artist_ids.length)}
            </span>
          </div>
          {err('artist_ids') && (
            <p className="mb-2 text-xs font-semibold text-red-700">
              {err('artist_ids')}
            </p>
          )}
          <QueryState q={artists}>
            <ul id={id('artist_ids')} tabIndex={-1} className="max-h-96 space-y-1 overflow-y-auto outline-none">
              {shownArtists.map((a) => (
                <li key={a.id}>
                  <label className="flex min-h-11 cursor-pointer items-center gap-3 p-1.5 hover:bg-b2b-bg">
                    <input type="checkbox" className="size-4" checked={f.artist_ids.includes(a.id)} onChange={(e) => setField('artist_ids', e.target.checked ? [...f.artist_ids, a.id] : f.artist_ids.filter((x) => x !== a.id))} />
                    {a.image_url && <Img src={a.image_url} alt="" width={32} height={32} variant={32} className="size-8 rounded-full object-cover" />}
                    <span className="min-w-0 text-sm font-semibold">
                      {a.name}
                      {pendingSet.has(a.id) && <span className="ml-2 text-xs font-normal text-b2b-muted">({t.lineupPending})</span>}
                    </span>
                    <span className="ml-auto text-xs text-b2b-muted">{a.city}</span>
                  </label>
                </li>
              ))}
              {!shownArtists.length && <li className="p-2 text-sm text-b2b-muted">{t.lineupNone}</li>}
            </ul>
          </QueryState>
        </Section>
        {extra}
      </div>

      <aside className="min-w-0 space-y-4 lg:sticky lg:top-4">
        <Card title={t.summary.title}>
          <p className={cx('mb-2 text-base font-bold break-words', !f.title.trim() && 'text-b2b-muted')}>{f.title.trim() || t.summary.untitled}</p>
          <dl>
            {summaryRow(t.summary.when, startsIso ? fmt.dateTime(startsIso) : t.summary.none)}
            {summaryRow(t.summary.where, f.venue_name.trim() ? `${f.venue_name.trim()}, ${f.city}` : t.summary.none)}
            {summaryRow(t.summary.poster, f.poster_url ? t.summary.posterSet : t.summary.posterNone)}
            {summaryRow(t.summary.tickets, create ? t.ticketsLine(types.length, fmt.num(totalQuota)) : t.ticketsLine(existingTickets?.length ?? 0, fmt.num(existingTickets?.reduce((s, x) => s + x.quota, 0) ?? 0)))}
            {summaryRow(t.summary.lineup, t.summary.lineupLine(f.artist_ids.length))}
          </dl>
        </Card>
        {notice && <div className="text-xs text-b2b-muted">{notice}</div>}
        <div className="flex flex-col gap-2 sm:flex-row lg:flex-col">
          <Button variant="ink" type="submit" size="lg" loading={busy} disabled={uploading} className="min-h-12 flex-1">
            {submitLabel}
          </Button>
          <Button variant="outline-ink" type="button" size="lg" onClick={onCancel} className="min-h-12 flex-1">
            {te.cancel}
          </Button>
        </div>
      </aside>
    </form>
  );
}
