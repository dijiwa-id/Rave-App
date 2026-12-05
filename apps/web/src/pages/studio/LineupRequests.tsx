import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmt } from '@/lib/api';
import { Button, Card, PageHeader, toast } from '@/components/ui';
import { Empty, QueryState } from '@/components/b2b/common';
import { useDict } from '@/lib/i18n';

interface LineupRequest {
  event_id: string;
  artist_id: string;
  artist_name: string | null;
  title: string;
  city: string;
  venue_name: string;
  starts_at: string;
  event_status: string;
}

/** B3b (#12): promotor mencantumkan artis di event → artis/manajemen menyetujui atau menolak di sini. */
export default function LineupRequests() {
  const t = useDict('b2b').studio.lineup;
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const q = useQuery({ queryKey: ['lineup-requests'], queryFn: () => api<{ data: LineupRequest[] }>('/v1/ticketing/lineup-requests') });

  async function decide(r: LineupRequest, action: 'approve' | 'decline') {
    const key = `${r.event_id}:${r.artist_id}`;
    setBusy(key);
    try {
      await api(`/v1/ticketing/events/${r.event_id}/lineup/${r.artist_id}/${action}`, { body: {} });
      toast.success(action === 'approve' ? t.approved : t.declined);
      qc.invalidateQueries({ queryKey: ['lineup-requests'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(null);
    }
  }

  const rows = q.data?.data ?? [];
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <QueryState q={q} empty={q.data && !rows.length ? <Empty title={t.emptyTitle} body={t.emptyBody} /> : undefined}>
        <div className="grid gap-4">
          {rows.map((r) => {
            const key = `${r.event_id}:${r.artist_id}`;
            return (
              <Card key={key} title={r.title}>
                <p className="text-sm text-b2b-muted">
                  {r.venue_name} · {r.city} · {fmt.date(r.starts_at)}
                </p>
                <p className="mt-2 text-sm">{t.asking(r.artist_name ?? '—')}</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  <Button size="sm" loading={busy === key} onClick={() => decide(r, 'approve')}>
                    {t.approve}
                  </Button>
                  <Button size="sm" variant="outline-ink" disabled={busy === key} onClick={() => decide(r, 'decline')}>
                    {t.decline}
                  </Button>
                </div>
              </Card>
            );
          })}
        </div>
      </QueryState>
    </div>
  );
}
