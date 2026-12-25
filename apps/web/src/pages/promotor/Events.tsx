import { useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Ban, Pencil, Plus, ScanLine } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import type { BookingSummary, EventDetail, EventSummary } from '@/lib/types';
import { Badge, Button, Field, Input, Modal, PageHeader, Textarea, toast } from '@/components/ui';
import { Empty, QueryState, Table, useCurrentPromotor } from '@/components/b2b/common';
import { EventForm, emptyTicket, toValues, useConfirmDiscard, type EventPayload, type EventValues } from '@/components/b2b/EventForm';
import { setting, usePlatformConfig } from '@/lib/platform';
import { useDict } from '@/lib/i18n';
import { Img } from '@/components/ui/Img';

type OrgEvent = EventSummary & { sold: number; revenue: number; checked_in: number };

/** Ubah detail event (PATCH /v1/ticketing/events/:id) lewat formulir bersama. Kategori tiket ditampilkan baca-saja. */
function EditEvent({ id, onClose }: { id: string; onClose: () => void }) {
  const org = useCurrentPromotor()!;
  const optOutDays = setting<number>(usePlatformConfig(), 'refund.reschedule_opt_out_days', 7);
  const qc = useQueryClient();
  const t = useDict('b2b').promotor.events;
  const q = useQuery({ queryKey: ['event', id], queryFn: () => api<EventDetail>(`/v1/ticketing/events/${id}`) });
  const lineup = useQuery({ queryKey: ['event-lineup', id], queryFn: () => api<{ requests: { artist_id: string; name: string | null; status: 'PENDING' | 'DECLINED'; note: string | null }[] }>(`/v1/ticketing/events/${id}/lineup`) });
  const confirmDiscard = useConfirmDiscard();
  const dirty = useRef(false);
  const e = q.data;
  const pending = lineup.data?.requests.filter((r) => r.status === 'PENDING').map((r) => r.artist_id) ?? [];
  const initial = useMemo(() => (e && lineup.data ? toValues(e, [...new Set([...e.artists.map((a) => a.id), ...pending])]) : null), [e, lineup.data]); // eslint-disable-line react-hooks/exhaustive-deps
  const close = async () => {
    if (dirty.current && !(await confirmDiscard())) return;
    onClose();
  };
  async function save(p: EventPayload) {
    const v = p.values;
    await api(`/v1/ticketing/events/${id}`, {
      method: 'PATCH',
      body: {
        title: v.title.trim(),
        description: v.description,
        city: v.city.trim(),
        venue_name: v.venue_name.trim(),
        venue_address: v.venue_address,
        maps_url: v.maps_url.trim() || null,
        starts_at: p.starts_at,
        ends_at: p.ends_at,
        poster_url: v.poster_url.trim() || null,
        rules: v.rules || null,
        ...(p.artistsChanged ? { artist_ids: v.artist_ids } : {}),
      },
    });
    toast.success(t.updated);
    qc.invalidateQueries({ queryKey: ['org-events'] });
    qc.invalidateQueries({ queryKey: ['event', id] });
    qc.invalidateQueries({ queryKey: ['event-lineup', id] });
    onClose();
  }
  return (
    <Modal open onClose={close} title={t.editTitle} wide="xl">
      <QueryState q={{ isLoading: q.isLoading || lineup.isLoading, error: q.error ?? lineup.error, data: e && lineup.data, refetch: () => (q.error ? q.refetch() : lineup.refetch()) }}>
        {e && initial && (
          <EventForm
            mode="edit"
            orgId={org.id}
            initial={initial}
            existingTickets={e.ticket_types}
            pendingArtistIds={pending}
            submitLabel={t.saveChanges}
            notice={e.status !== 'DRAFT' ? t.publishedNote(optOutDays) : undefined}
            extra={
              lineup.data?.requests.length ? (
                <div className="border-2 border-b2b-ink p-3 text-sm">
                  <p className="font-bold">{t.lineupStatus.title}</p>
                  <ul className="mt-1 space-y-0.5">
                    {lineup.data.requests.map((r) => (
                      <li key={r.artist_id}>
                        {r.name ?? r.artist_id} — {r.status === 'PENDING' ? t.lineupStatus.pending : t.lineupStatus.declined}
                        {r.note ? ` (“${r.note}”)` : ''}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : undefined
            }
            onSubmit={save}
            onCancel={close}
            onDirtyChange={(d) => (dirty.current = d)}
          />
        )}
      </QueryState>
    </Modal>
  );
}

/** Batalkan event: semua pembeli direfund penuh (termasuk biaya layanan) — tidak dapat diurungkan. */
function CancelEvent({ event, onClose }: { event: OrgEvent; onClose: () => void }) {
  const qc = useQueryClient();
  const sla = setting<number>(usePlatformConfig(), 'refund.event_cancel_sla_days', 14);
  const [reason, setReason] = useState('');
  const [confirm, setConfirm] = useState('');
  const [busy, setBusy] = useState(false);
  const t = useDict('b2b').promotor.events;
  const ok = reason.trim().length >= 10 && confirm.trim().toUpperCase() === t.confirmWord;
  async function submit() {
    setBusy(true);
    try {
      const r = await api<{ refunds: { requested: number; queued: number } }>(`/v1/ticketing/events/${event.id}/cancel`, { body: { reason: reason.trim() } });
      const n = r.refunds.requested + r.refunds.queued;
      toast.success(n ? t.cancelledRefunds(fmt.num(n)) : t.cancelled);
      qc.invalidateQueries({ queryKey: ['org-events'] });
      onClose();
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal open onClose={onClose} title={t.cancelTitle}>
      <div className="space-y-4 text-sm">
        <p>
          <strong>{event.title}</strong> · {fmt.dateTime(event.starts_at)}
        </p>
        <ul className="list-disc space-y-1 rounded-none border border-red-500/30 bg-red-500/5 p-4 pl-8 text-b2b-ink">
          <li>{event.sold ? t.soldRefund(fmt.num(event.sold)) : t.noneSold}</li>
          <li>{t.refundSla(sla)}</li>
          <li>{t.irreversible}</li>
        </ul>
        <Field label={t.cancelReason} hint={t.cancelReasonHint}>
          <Textarea value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.cancelReasonPlaceholder} />
        </Field>
        <Field label={t.typeToConfirm(t.confirmWord)}>
          <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} />
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="outline-ink" onClick={onClose}>
            {t.back}
          </Button>
          <Button variant="danger" loading={busy} disabled={!ok} onClick={submit}>
            {t.cancelTitle}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export function useOrgEvents() {
  const org = useCurrentPromotor()!;
  return useQuery({ queryKey: ['org-events', org.id], queryFn: () => api<{ data: OrgEvent[] }>(`/v1/ticketing/orgs/${org.id}/events`) });
}

export function PromotorEvents() {
  const q = useOrgEvents();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<OrgEvent | null>(null);
  const t = useDict('b2b').promotor.events;
  const STATUS_LABEL: Record<string, string> = t.status;
  async function publish(id: string) {
    setBusy(id);
    try {
      await api(`/v1/ticketing/events/${id}/publish`, { body: {} });
      toast.success(t.published);
      qc.invalidateQueries({ queryKey: ['org-events'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  }
  return (
    <div>
      <PageHeader
        title={t.pageTitle}
        subtitle={t.pageSubtitle}
        actions={
          <Link to="/promotor/events/new">
            <Button variant="ink" icon={<Plus className="size-4" />}>
              {t.newEvent}
            </Button>
          </Link>
        }
      />
      <QueryState q={q} empty={q.data && !q.data.data.length ? <Empty title={t.emptyTitle} body={t.emptyBody} /> : undefined}>
        <Table head={[t.head.event, t.head.date, t.head.status, t.head.sold, t.head.revenue, t.head.checkin, '']}>
          {q.data?.data.map((e) => (
            <tr key={e.id}>
              <td className="px-4 py-3">
                <div className="flex items-center gap-3">
                  {e.poster_url ? <Img src={e.poster_url} alt="" width={44} height={44} variant={44} className="size-11 rounded-none object-cover" /> : <div className="size-11 rounded-none bg-b2b-bg" />}
                  <div>
                    <p className="font-bold">{e.title}</p>
                    <p className="text-xs text-b2b-muted">
                      {e.venue_name}, {e.city}
                    </p>
                  </div>
                </div>
              </td>
              <td className="px-4 py-3 whitespace-nowrap">{fmt.dateTime(e.starts_at)}</td>
              <td className="px-4 py-3">
                <Badge tone={e.status === 'PUBLISHED' ? 'green' : e.status === 'CANCELLED' ? 'red' : 'neutral'}>{STATUS_LABEL[e.status] ?? e.status}</Badge>
              </td>
              <td className="px-4 py-3 tabular-nums">{fmt.num(e.sold)}</td>
              <td className="px-4 py-3 tabular-nums">{fmt.idrShort(e.revenue)}</td>
              <td className="px-4 py-3 tabular-nums">{fmt.num(e.checked_in)}</td>
              <td className="space-x-3 px-4 py-3 text-right whitespace-nowrap">
                {(e.status === 'DRAFT' || e.status === 'PUBLISHED') && (
                  <button onClick={() => setEditing(e.id)} aria-label={t.editAria(e.title)} className="inline-flex items-center gap-1 align-middle text-sm font-bold text-b2b-muted hover:text-b2b-ink">
                    <Pencil className="size-4" /> {t.edit}
                  </button>
                )}
                {(e.status === 'DRAFT' || e.status === 'PUBLISHED') && (
                  <button onClick={() => setCancelling(e)} aria-label={t.cancelAria(e.title)} className="inline-flex items-center gap-1 align-middle text-sm font-bold text-red-600 hover:text-red-700">
                    <Ban className="size-4" /> {t.cancelShort}
                  </button>
                )}
                {e.status === 'DRAFT' && (
                  <Button size="sm" variant="ink" loading={busy === e.id} onClick={() => publish(e.id)}>
                    {t.publish}
                  </Button>
                )}
                {e.status === 'PUBLISHED' && (
                  <Link to={`/promotor/events/${e.id}/checkin`} className="inline-flex items-center gap-1 text-sm font-bold underline">
                    <ScanLine className="size-4" /> {t.checkin}
                  </Link>
                )}
              </td>
            </tr>
          ))}
        </Table>
      </QueryState>
      {editing && <EditEvent id={editing} onClose={() => setEditing(null)} />}
      {cancelling && <CancelEvent event={cancelling} onClose={() => setCancelling(null)} />}
    </div>
  );
}

export function NewEvent() {
  const org = useCurrentPromotor()!;
  const nav = useNavigate();
  const qc = useQueryClient();
  const bookings = useQuery({
    queryKey: ['bookings', 'promotor', undefined, org.id, 'event'],
    queryFn: () => api<{ data: BookingSummary[] }>('/v1/booking/bookings', { query: { side: 'promotor', org_id: org.id } }),
  });
  const booked = bookings.data?.data.filter((b) => ['BOOKED', 'BOOKED_AND_SECURED', 'SHOW_DAY'].includes(b.status)) ?? [];
  const d = useDict('b2b').promotor;
  const t = d.newEvent;
  const initial = useMemo<EventValues>(
    () => ({ booking_id: '', title: '', description: '', city: 'Bandung', venue_name: '', venue_address: '', maps_url: '', starts_at: '', ends_at: '', poster_url: '', rules: t.defaultRules, artist_ids: [] }),
    [t.defaultRules],
  );
  const initialTickets = useMemo(() => [emptyTicket({ name: t.defaultPresale, price: 75_000, quota: 200, max_per_account: 2, presale: true }), emptyTicket({ name: t.defaultRegular, price: 100_000, quota: 800 })], [t.defaultPresale, t.defaultRegular]);
  const confirmDiscard = useConfirmDiscard();
  const dirty = useRef(false);

  async function submit(p: EventPayload) {
    const v = p.values;
    await api<EventDetail>('/v1/ticketing/events', {
      body: {
        org_id: org.id,
        booking_id: v.booking_id || undefined,
        title: v.title.trim(),
        description: v.description,
        city: v.city.trim(),
        venue_name: v.venue_name.trim(),
        venue_address: v.venue_address,
        maps_url: v.maps_url.trim() || undefined,
        starts_at: p.starts_at,
        ends_at: p.ends_at,
        poster_url: v.poster_url.trim() || undefined,
        artist_ids: v.artist_ids,
        rules: v.rules || undefined,
        ticket_types: p.tickets,
      },
    });
    toast.success(t.created);
    qc.invalidateQueries({ queryKey: ['org-events'] });
    nav('/promotor/events');
  }
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <EventForm
        mode="create"
        orgId={org.id}
        initial={initial}
        initialTickets={initialTickets}
        bookings={booked}
        // Booking: tanggal acara + jam default 19:00–23:00 WIB.
        onPickBooking={(b) => ({ title: b.event_name, city: b.city, venue_name: b.venue, starts_at: `${b.event_date}T19:00`, ends_at: `${b.event_date}T23:00`, artist_ids: [b.artist.id] })}
        submitLabel={t.saveDraft}
        notice={t.revenueNote}
        onSubmit={submit}
        onCancel={async () => {
          if (dirty.current && !(await confirmDiscard())) return;
          nav('/promotor/events');
        }}
        onDirtyChange={(x) => (dirty.current = x)}
      />
    </div>
  );
}
