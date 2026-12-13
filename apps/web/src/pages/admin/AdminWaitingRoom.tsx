import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmt } from '@/lib/api';
import { label } from '@/lib/label';
import { useDict } from '@/lib/i18n';
import { isSuperAdmin, useAuth } from '@/stores/auth';
import { setting, usePlatformConfig } from '@/lib/platform';
import { serviceHref } from '@/lib/raveServices';
import type { Paged, WaitingRoomMode } from '@/lib/types';
import { Badge, Button, Input, PageHeader, Select, toast } from '@/components/ui';
import { Empty, QueryState, Table } from '@/components/b2b/common';

interface Row {
  id: string;
  slug: string;
  title: string;
  org_id: string;
  starts_at: string;
  status: string;
  total_quota: number;
  sold: number;
  reserved: number;
  waiting_room: WaitingRoomMode;
  waiting_room_active: boolean;
  queue_waiting: number;
}

function ModeSelect({ row, onSaved }: { row: Row; onSaved: (r: Row) => void }) {
  const t = useDict('admin').waitingRoom;
  const [val, setVal] = useState<WaitingRoomMode>(row.waiting_room);
  const [busy, setBusy] = useState(false);
  useEffect(() => setVal(row.waiting_room), [row.waiting_room]);
  async function change(next: WaitingRoomMode) {
    const prev = val;
    setVal(next);
    setBusy(true);
    try {
      const r = await api<{ waiting_room: WaitingRoomMode; waiting_room_active: boolean }>(`/v1/admin/ticketing/events/${row.id}/waiting-room`, { method: 'PATCH', body: { mode: next } });
      onSaved({ ...row, waiting_room: r.waiting_room, waiting_room_active: r.waiting_room_active });
      toast.success(t.saved);
    } catch (err) {
      setVal(prev);
      toast.error(err);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Select aria-label={t.modeFor(row.title)} value={val} disabled={busy} onChange={(x) => change(x.target.value as WaitingRoomMode)} className="w-full sm:w-40">
      <option value="auto">{t.modes.auto}</option>
      <option value="on">{t.modes.on}</option>
      <option value="off">{t.modes.off}</option>
    </Select>
  );
}

/** Back Office → Ruang tunggu tiket (#36): mode per event + antrean berjalan. Izin `ticketing.manage`. */
export function AdminWaitingRoom() {
  const d = useDict('admin');
  const t = d.waitingRoom;
  const qc = useQueryClient();
  const superAdmin = isSuperAdmin(useAuth((s) => s.user));
  const cfg = usePlatformConfig();
  const globalOn = setting<boolean>(cfg, 'ticketing.waiting_room_enabled', false);
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [scope, setScope] = useState<'upcoming' | 'all'>('upcoming');
  useEffect(() => {
    const h = setTimeout(() => setQ(text.trim()), 350);
    return () => clearTimeout(h);
  }, [text]);

  const list = useInfiniteQuery({
    queryKey: ['admin-waiting-room', q, scope],
    initialPageParam: undefined as string | undefined,
    queryFn: ({ pageParam }) => api<Paged<Row>>('/v1/admin/ticketing/events', { query: { q: q || undefined, scope, limit: 25, cursor: pageParam } }),
    getNextPageParam: (p) => p.next_cursor ?? undefined,
    staleTime: 10_000,
    refetchInterval: 15_000,
  });
  const rows = list.data?.pages.flatMap((p) => p.data) ?? [];

  function patch(r: Row) {
    qc.setQueryData(['admin-waiting-room', q, scope], (old: typeof list.data) => old && { ...old, pages: old.pages.map((p) => ({ ...p, data: p.data.map((x) => (x.id === r.id ? { ...x, ...r } : x)) })) });
  }

  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      {!globalOn && (
        <div role="status" className="mb-4 border-2 border-amber-600 bg-amber-50 p-3 text-sm text-b2b-ink">
          <p className="font-bold">{t.globalOffTitle}</p>
          <p className="mt-1">{t.globalOffBody}</p>
        </div>
      )}
      <p className="mb-4 text-sm text-b2b-muted">
        {t.globalNote}{' '}
        {superAdmin ? (
          <Link to={serviceHref('ticketing')} className="font-bold text-b2b-ink underline">
            {t.globalLink}
          </Link>
        ) : (
          t.globalSuperOnly
        )}
      </p>
      <div className="mb-4 flex flex-col gap-3 sm:flex-row sm:items-center">
        <Input type="search" aria-label={t.search} placeholder={t.search} value={text} onChange={(e) => setText(e.target.value)} className="w-full sm:w-72" />
        <div role="radiogroup" aria-label={t.scopeLabel} className="flex gap-2">
          {(['upcoming', 'all'] as const).map((v) => (
            <button key={v} type="button" role="radio" aria-checked={scope === v} onClick={() => setScope(v)} className={`min-h-11 border-2 px-4 text-sm font-bold ${scope === v ? 'border-b2b-ink bg-b2b-ink text-white' : 'border-b2b-line'}`}>
              {t.scope[v]}
            </button>
          ))}
        </div>
      </div>
      <QueryState q={{ isLoading: list.isLoading, error: list.error, data: list.data, refetch: list.refetch }} empty={!rows.length ? <Empty title={t.emptyTitle} body={q ? t.emptySearch : t.emptyBody} /> : undefined}>
        <Table head={[t.cols.event, t.cols.date, t.cols.status, t.cols.sold, t.cols.queue, t.cols.active, t.cols.mode]}>
          {rows.map((r) => (
            <tr key={r.id}>
              <td className="max-w-[16rem] px-4 py-3">
                <Link to={`/app/events/${r.slug}`} target="_blank" rel="noreferrer" className="font-bold hover:underline">
                  {r.title}
                </Link>
              </td>
              <td className="px-4 py-3 whitespace-nowrap">{fmt.dateTime(r.starts_at)}</td>
              <td className="px-4 py-3">{label(d.common.status, r.status)}</td>
              <td className="px-4 py-3 whitespace-nowrap tabular-nums">
                {fmt.num(r.sold)} / {fmt.num(r.total_quota)}
                {r.reserved > 0 && <span className="block text-xs text-b2b-muted">{t.reserved(fmt.num(r.reserved))}</span>}
              </td>
              <td className="px-4 py-3 tabular-nums">{fmt.num(r.queue_waiting)}</td>
              <td className="px-4 py-3">
                <Badge tone={r.waiting_room_active ? 'green' : 'neutral'}>{r.waiting_room_active ? t.active : t.inactive}</Badge>
              </td>
              <td className="px-4 py-3">
                <ModeSelect row={r} onSaved={patch} />
              </td>
            </tr>
          ))}
        </Table>
        {list.hasNextPage && (
          <div className="mt-4 text-center">
            <Button variant="outline-ink" loading={list.isFetchingNextPage} onClick={() => list.fetchNextPage()}>
              {t.loadMore}
            </Button>
          </div>
        )}
      </QueryState>
    </div>
  );
}
