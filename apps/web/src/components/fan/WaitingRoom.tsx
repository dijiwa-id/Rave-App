import { useCallback, useEffect, useRef, useState } from 'react';
import { Clock, Users } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import type { QueueState } from '@/lib/types';
import { admittedLeftMs, isPolling, pollDelayMs } from '@/lib/waitingRoom';
import { cx } from '@/components/ui';
import { useDict } from '@/lib/i18n';

/**
 * Antrean tiket (waiting room, #36). Polling GET sesuai `retry_after_s` (min 3 dtk), berhenti saat tab
 * tersembunyi & lanjut saat terlihat, berhenti saat unmount. `enabled` = event memakai waiting room.
 */
export function useWaitingRoom(eventId: string | undefined, enabled: boolean, signedIn: boolean) {
  const url = `/v1/ticketing/events/${eventId}/queue`;
  const [q, setQ] = useState<QueueState | null>(null);
  const [joining, setJoining] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [pollFailed, setPollFailed] = useState(false);
  const delay = useRef(pollDelayMs(0));
  const waiting = isPolling(q?.status);

  // Pulihkan status (mis. setelah refresh halaman) — tanpa efek samping di server.
  useEffect(() => {
    if (!eventId || !enabled || !signedIn) return;
    let stop = false;
    api<QueueState>(url).then((r) => !stop && setQ(r)).catch(() => {});
    return () => {
      stop = true;
    };
  }, [eventId, enabled, signedIn, url]);

  useEffect(() => {
    if (!waiting) return;
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      clearTimeout(timer);
      if (!stop && !document.hidden) timer = setTimeout(run, delay.current);
    };
    async function run() {
      clearTimeout(timer);
      if (stop) return;
      try {
        const r = await api<QueueState>(url);
        if (stop) return;
        delay.current = pollDelayMs(r.retry_after_s);
        setPollFailed(false);
        setQ(r);
        if (!isPolling(r.status)) return;
      } catch {
        if (stop) return;
        setPollFailed(true);
      }
      schedule();
    }
    const onVis = () => (document.hidden ? clearTimeout(timer) : void run());
    document.addEventListener('visibilitychange', onVis);
    schedule();
    return () => {
      stop = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVis);
    };
  }, [waiting, url]);

  // Jendela beli habis → minta status terbaru (biasanya `expired`).
  const until = q?.status === 'admitted' ? q.admitted_until : null;
  useEffect(() => {
    if (!until) return;
    const ms = admittedLeftMs({ admitted_until: until }) + 500;
    const t = setTimeout(() => api<QueueState>(url).then(setQ).catch(() => {}), ms);
    return () => clearTimeout(t);
  }, [until, url]);

  const join = useCallback(async () => {
    setJoining(true);
    setError(null);
    try {
      const r = await api<QueueState>(url, { method: 'POST', body: {} });
      delay.current = pollDelayMs(r.retry_after_s);
      setQ(r);
    } catch (e) {
      setError(e);
    } finally {
      setJoining(false);
    }
  }, [url]);

  return { q, join, joining, error, pollFailed };
}

function Left({ until }: { until: string }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = admittedLeftMs({ admitted_until: until }, now);
  return <span className={cx('font-mono font-bold tabular-nums', left < 60_000 && 'text-red-400')}>{fmt.duration(left)}</span>;
}

/** Kartu "Anda punya waktu X untuk membeli" di atas pemilih tiket. */
export function AdmittedBanner({ until }: { until: string | null }) {
  const d = useDict('fan').event.wr;
  return (
    <div role="status" className="mb-4 border border-rave-primary/50 bg-rave-primary/10 p-3 text-sm">
      <p className="font-bold">{d.admittedTitle}</p>
      <p className="mt-1 flex items-center gap-1.5 text-rave-muted">
        <Clock className="size-3.5" aria-hidden="true" /> {d.admittedBody}{' '}
        {until ? <Left until={until} /> : null}
      </p>
    </div>
  );
}

/** Panel antrean menggantikan pemilih tiket selama belum diizinkan masuk. */
export function WaitingRoomPanel({ wr, onJoin, busy }: { wr: ReturnType<typeof useWaitingRoom>; onJoin: () => void; busy: boolean }) {
  const d = useDict('fan').event.wr;
  const { q, joining, error, pollFailed } = wr;
  const status = q?.status ?? 'not_joined';
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (status === 'waiting') heading.current?.focus();
  }, [status]);

  const title = status === 'waiting' ? d.waitingTitle : status === 'expired' ? d.expiredTitle : status === 'sold_out' ? d.soldOutTitle : d.introTitle;
  return (
    <div>
      <h3 ref={heading} tabIndex={-1} className="mb-2 flex items-center gap-2 text-base font-bold outline-none focus-visible:underline">
        <Users className="size-4" aria-hidden="true" /> {title}
      </h3>
      <div aria-live="polite" aria-atomic="true" className="text-sm text-rave-muted">
        {status === 'waiting' && (
          <>
            <p className="my-3 text-4xl font-black text-white tabular-nums">{q?.position != null ? `#${fmt.num(q.position)}` : '…'}</p>
            <p>{d.waitingBody}</p>
            <p className="mt-2 font-bold text-white">{d.keepOpen}</p>
            {pollFailed && <p className="mt-2 text-amber-300">{d.pollFailed}</p>}
          </>
        )}
        {status === 'expired' && <p>{d.expiredBody}</p>}
        {status === 'sold_out' && <p>{d.soldOutBody}</p>}
        {(status === 'not_joined' || status === 'inactive') && <p>{d.introBody}</p>}
      </div>
      {error != null && (
        <p role="alert" className="mt-3 text-sm text-red-300">
          {error instanceof Error ? error.message : d.joinFailed}
        </p>
      )}
      {status !== 'waiting' && status !== 'sold_out' && (
        <button type="button" disabled={joining || busy} onClick={onJoin} className="mt-4 min-h-11 w-full rounded-none bg-rave-primary py-3 font-bold text-rave-on-primary transition hover:scale-[1.02] disabled:opacity-40">
          {joining ? d.joining : status === 'expired' ? d.rejoin : d.join}
        </button>
      )}
    </div>
  );
}
