import { useCallback, useEffect, useRef, useState } from 'react';
import { Camera, CameraOff, CloudOff, RefreshCw, Wifi } from 'lucide-react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import StatusMark from '@/components/reactbits/StatusMark';
import { api, ApiError, fmt } from '@/lib/api';
import { safeGet, safeSet } from '@/lib/storage';
import { Button, Card, Field, Input, PageHeader, Select, Stat, Tabs, useTabParam, type TabDef } from '@/components/ui';
import { BarList } from '@/components/b2b/charts';
import { Empty, QueryState } from '@/components/b2b/common';
import { useOrgEvents } from './Events';
import { localeTag, useDict } from '@/lib/i18n';
import { QrCameraScanner } from '@/components/b2b/QrCameraScanner';
import { admit, deviceId, indexPack, offlineStore, packUsable, validateOffline, type CheckinPack, type PackIndex, type QueuedScan } from '@/lib/checkin-offline';

type Reason = 'INVALID' | 'DUPLICATE' | 'WRONG_EVENT' | 'EXPIRED_CODE' | 'NETWORK' | 'ERROR' | 'BAD_TIME' | 'PACK_EXPIRED';
type Result = { ok: boolean; reason?: Reason; message?: string; offline?: boolean; ticket?: { id: string; type_name: string; holder_name: string; checked_in_at?: string | null; gate?: string | null } };
type SyncResult = { client_id: string; ok: boolean; reason?: Reason; ticket?: { holder_name: string; type_name: string; checked_in_at?: string | null; gate?: string | null } };
type CheckinTab = 'scan' | 'attendance' | 'offline' | 'history';
const CHECKIN_TABS: readonly CheckinTab[] = ['scan', 'attendance', 'offline', 'history'];
const SYNC_BATCH = 200;
const PACK_REFRESH_MS = 5 * 60_000;

/** Check-in gate (REQ-TIX-04): validasi QR berputar, anti duplikasi, multi-gate, statistik real-time. */
export default function Checkin() {
  const { id } = useParams();
  const nav = useNavigate();
  const events = useOrgEvents();
  const [gate, setGate] = useState(() => safeGet('rave-gate') ?? 'Gate A');
  const [payload, setPayload] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [log, setLog] = useState<{ at: string; ok: boolean; text: string }[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const t = useDict('b2b').promotor.checkin;
  const REASON: Record<string, string> = t.reason;
  const stats = useQuery({
    queryKey: ['checkin-stats', id],
    queryFn: () => api<{ sold: number; checked_in: number; by_gate: { gate: string; count: number }[] }>(`/v1/ticketing/events/${id}/checkin-stats`),
    enabled: !!id,
    // Berhenti polling bila event tidak bisa diakses (403/404) — jangan membanjiri API tiap 5 detik.
    refetchInterval: (q) => (q.state.error ? false : 5000),
  });
  const noAccess = stats.error instanceof ApiError && (stats.error.status === 403 || stats.error.status === 404) ? stats.error.status : null;
  useEffect(() => safeSet('rave-gate', gate), [gate]);

  // ---- Mode offline (#26 tahap 2): paket di IndexedDB, antrean scan, sinkron otomatis ----
  const [online, setOnline] = useState(() => (typeof navigator === 'undefined' ? true : navigator.onLine));
  const [pack, setPack] = useState<CheckinPack | null>(null);
  const idx = useRef<PackIndex | null>(null);
  const [packBusy, setPackBusy] = useState(false);
  const [packError, setPackError] = useState<string | null>(null);
  const [pending, setPending] = useState(0);
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<SyncResult[]>([]);
  const [camera, setCamera] = useState(false);
  const camLast = useRef({ payload: '', at: 0 }); // cooldown scan kamera bertahan lintas tab
  const [tab, setTab] = useTabParam<CheckinTab>('tab', CHECKIN_TABS, 'scan');

  useEffect(() => {
    const on = () => setOnline(true);
    const off = () => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => {
      window.removeEventListener('online', on);
      window.removeEventListener('offline', off);
    };
  }, []);

  const loadLocal = useCallback(async () => {
    if (!id) return;
    const [p, q, done] = await Promise.all([offlineStore.loadPack(id), offlineStore.pending(id), offlineStore.synced(id)]);
    setPack(p ?? null);
    idx.current = p ? indexPack(p, [...done, ...q]) : null;
    setPending(q.length);
  }, [id]);
  useEffect(() => {
    void loadLocal().catch(() => {});
  }, [loadLocal]);

  async function downloadPack() {
    if (!id) return;
    setPackBusy(true);
    setPackError(null);
    try {
      const p = await api<CheckinPack>(`/v1/ticketing/events/${id}/checkin-pack`);
      await offlineStore.savePack(p);
      await loadLocal();
    } catch (e: any) {
      setPackError(e?.message ?? t.packFailed);
    } finally {
      setPackBusy(false);
    }
  }
  async function removePack() {
    if (!id) return;
    await offlineStore.dropPack(id);
    await loadLocal();
  }

  const syncingRef = useRef(false);
  // Ref ke objek yang identitasnya berubah tiap render (query, kamus) agar `sync` stabil dan efek tidak berulang.
  const live = useRef({ stats, t });
  live.current = { stats, t };
  const sync = useCallback(async () => {
    const { t } = live.current;
    if (!id || syncingRef.current) return;
    const q = await offlineStore.pending(id);
    if (!q.length) return setPending(0);
    syncingRef.current = true;
    setSyncing(true);
    let ok = 0;
    const bad: SyncResult[] = [];
    try {
      for (let i = 0; i < q.length; i += SYNC_BATCH) {
        const chunk = q.slice(i, i + SYNC_BATCH);
        const r = await api<{ results: SyncResult[] }>(`/v1/ticketing/events/${id}/checkin-sync`, {
          body: { device_id: deviceId(), scans: chunk.map((s) => ({ client_id: s.client_id, payload: s.payload, gate: s.gate, scanned_at: s.scanned_at })) },
        });
        ok += r.results.filter((x) => x.ok).length;
        bad.push(...r.results.filter((x) => !x.ok));
        await offlineStore.markSynced(chunk);
      }
      setSyncMsg(t.syncDone(ok, bad.length));
      if (bad.length) setConflicts((c) => [...bad, ...c].slice(0, 50));
      void live.current.stats.refetch();
    } catch {
      /* masih offline / server sibuk — dicoba lagi otomatis */
    } finally {
      syncingRef.current = false;
      setSyncing(false);
      setPending((await offlineStore.pending(id)).length);
    }
  }, [id]);

  // Sinkron saat kembali online + berkala; paket diperbarui berkala agar status dari gate lain ikut terbawa.
  useEffect(() => {
    if (!online) return;
    void sync();
    const s = setInterval(() => void sync(), 15_000);
    const r = setInterval(() => {
      if (idx.current) void downloadPack();
    }, PACK_REFRESH_MS);
    return () => {
      clearInterval(s);
      clearInterval(r);
    };
  }, [online, sync]); // eslint-disable-line react-hooks/exhaustive-deps

  async function checkOffline(p: string): Promise<Result> {
    const i = idx.current;
    if (!i) return { ok: false, reason: 'NETWORK' };
    const now = new Date();
    const r = await validateOffline(i, p, now.getTime());
    if (r.ok) {
      const scan: QueuedScan = { client_id: crypto.randomUUID(), event_id: id!, payload: p.trim(), gate: gateRef.current, scanned_at: now.toISOString(), local_ok: true };
      await offlineStore.enqueue(scan);
      admit(i, scan.payload, scan.scanned_at, scan.gate);
      setPending((n) => n + 1);
    }
    return { ...r, offline: true };
  }

  // Antrean scan: scanner gate mengirim Enter beruntun — scan yang masuk saat pemeriksaan berjalan diproses berurutan, tidak hilang.
  const queue = useRef<string[]>([]);
  const draining = useRef(false);
  const gateRef = useRef(gate);
  gateRef.current = gate;

  // Scanner kabel (keyboard wedge) saat operator sedang di tab lain: rangkaian ketikan cepat + Enter tidak boleh hilang —
  // payload diantrekan lalu operator dikembalikan ke tab Pindai.
  const wedge = useRef({ buf: '', at: 0 });
  useEffect(() => {
    if (tab === 'scan' || !id) return;
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      if (el && (/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName) || el.isContentEditable)) return;
      const w = wedge.current;
      const now = Date.now();
      if (e.key === 'Enter') {
        const p = w.buf;
        w.buf = '';
        if (p.length >= 8) {
          // Enter milik scanner: jangan sampai juga "mengklik" tombol tab yang sedang fokus (membatalkan pindah ke Pindai).
          e.preventDefault();
          queue.current.push(p);
          void drain();
          setTab('scan', undefined, { replace: true });
        }
        return;
      }
      if (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey) return;
      w.buf = now - w.at > 80 ? e.key : w.buf + e.key;
      w.at = now;
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  function check(e: React.FormEvent) {
    e.preventDefault();
    const p = payload.trim();
    if (!p) return;
    setPayload('');
    queue.current.push(p);
    void drain();
    input.current?.focus();
  }

  async function drain() {
    if (draining.current) return;
    draining.current = true;
    setBusy(true);
    try {
      while (queue.current.length) await checkOne(queue.current.shift()!);
    } finally {
      draining.current = false;
      setBusy(false);
      input.current?.focus();
    }
  }

  function show(r: Result) {
    setResult(r);
    const text = r.ok ? `${r.ticket?.holder_name ?? t.ticket} · ${r.ticket?.type_name ?? ''}${r.offline ? ` · ${t.offlineBadge}` : ''}` : (r.message ?? REASON[r.reason ?? 'INVALID']);
    setLog((l) => [{ at: new Date().toISOString(), ok: r.ok, text }, ...l].slice(0, 20));
  }

  async function checkOne(p: string) {
    // Tanpa jaringan + ada paket → langsung validasi di perangkat (tidak menunggu timeout).
    if (!navigator.onLine && packUsable(idx.current?.pack)) return show(await checkOffline(p));
    try {
      const r = await api<Result>('/v1/ticketing/checkin', { body: { event_id: id, payload: p, gate: gateRef.current } });
      show(r);
      void stats.refetch();
    } catch (err: any) {
      // Gangguan jaringan/server ≠ tiket tidak valid: jangan menolak pemegang tiket sah karena koneksi putus.
      const offline = !(err instanceof ApiError) || err.status >= 500;
      if (offline && packUsable(idx.current?.pack)) return show(await checkOffline(p));
      show({ ok: false, reason: offline ? 'NETWORK' : 'ERROR', message: offline ? undefined : err.message });
    }
  }

  function onCameraScan(p: string) {
    queue.current.push(p);
    void drain();
  }

  if (!id)
    return (
      <div>
        <PageHeader title={t.title} subtitle={t.pickSubtitle} />
        <QueryState q={events} empty={events.data && !events.data.data.filter((e) => e.status === 'PUBLISHED').length ? <Empty title={t.emptyTitle} body={t.emptyBody} /> : undefined}>
          <div className="grid gap-3 sm:grid-cols-2">
            {events.data?.data
              .filter((e) => e.status === 'PUBLISHED')
              .map((e) => (
                <button key={e.id} onClick={() => nav(`/promotor/events/${e.id}/checkin`)} className="rounded-none border border-b2b-line bg-b2b-card p-4 text-left hover:border-b2b-ink">
                  <p className="font-bold">{e.title}</p>
                  <p className="text-sm text-b2b-muted">
                    {fmt.dateTime(e.starts_at)} · {e.venue_name}
                  </p>
                </button>
              ))}
          </div>
        </QueryState>
      </div>
    );

  // Event milik organisasi lain / tidak ada: scanner tidak dirender sama sekali (bukan sekadar dinonaktifkan).
  if (noAccess)
    return (
      <div>
        <PageHeader title={t.title} />
        <Empty
          title={noAccess === 404 ? t.notFoundTitle : t.forbiddenTitle}
          body={noAccess === 404 ? t.notFoundBody : t.forbiddenBody}
          action={
            <Button variant="ink" onClick={() => nav('/promotor/checkin')}>
              {t.backToEvents}
            </Button>
          }
        />
      </div>
    );

  const ev = events.data?.data.find((e) => e.id === id);
  const tabs: TabDef[] = [
    {
      id: 'scan',
      label: t.tabs.scan,
      // Dirender hanya saat aktif: kamera (QrCameraScanner) otomatis berhenti di tab lain dan lanjut saat kembali;
      // gate, payload & hasil terakhir disimpan di state halaman sehingga tidak hilang.
      render: () => (
        <div className="space-y-6">
          <Card>
            <form onSubmit={check} className="flex flex-wrap items-end gap-3">
              <Field label={t.gate}>
                <Select value={gate} onChange={(e) => setGate(e.target.value)}>
                  {['Gate A', 'Gate B', 'Gate C', 'VIP'].map((g) => (
                    <option key={g}>{g}</option>
                  ))}
                </Select>
              </Field>
              <div className="min-w-64 flex-1">
                <Field label={t.payload}>
                  <Input ref={input} autoFocus value={payload} onChange={(e) => setPayload(e.target.value)} placeholder={t.payloadPlaceholder} className="font-mono" />
                </Field>
              </div>
              <Button variant="ink" type="submit">
                {t.validate}
              </Button>
              <Button type="button" onClick={() => setCamera((c) => !c)} aria-pressed={camera}>
                {camera ? <CameraOff className="size-4" /> : <Camera className="size-4" />} {camera ? t.cameraStop : t.cameraStart}
              </Button>
            </form>
            {camera && (
              <div className="mt-4">
                <QrCameraScanner lastRef={camLast} onScan={onCameraScan} labels={{ denied: t.cameraDenied, unavailable: t.cameraUnavailable, hint: t.cameraHint }} />
              </div>
            )}
          </Card>
          <Card>
            <div className="flex min-h-40 flex-col items-center justify-center gap-3 text-center" aria-live="assertive">
              {busy ? (
                <StatusMark status="running" size={72} label={t.checking} />
              ) : result ? (
                <>
                  <StatusMark key={log[0]?.at} status={result.ok ? 'done' : 'failed'} size={88} label={result.ok ? (result.offline ? t.admittedOffline : t.admitted) : result.reason === 'NETWORK' ? t.networkFailed : t.rejected} doneColor="#16a34a" errorColor="#dc2626" />
                  <p className={`text-2xl font-extrabold ${result.ok ? 'text-emerald-700' : 'text-red-600'}`}>{result.ok ? t.allowEntry : (result.message ?? REASON[result.reason ?? 'INVALID'])}</p>
                  {result.ticket && (
                    <p className="text-sm text-b2b-muted">
                      {result.ticket.holder_name} · {result.ticket.type_name}
                      {result.reason === 'DUPLICATE' && result.ticket.checked_in_at && t.checkedInAt(fmt.dateTime(result.ticket.checked_in_at))}
                      {result.reason === 'DUPLICATE' && result.ticket.gate && ` · ${result.ticket.gate}`}
                    </p>
                  )}
                  {result.offline && <p className="text-xs font-bold uppercase text-b2b-muted">{t.offlineBadge}</p>}
                </>
              ) : (
                <StatusMark status="pending" size={72} label={t.ready} />
              )}
            </div>
          </Card>
        </div>
      ),
    },
    {
      id: 'attendance',
      label: t.tabs.attendance,
      render: () => (
        <div className="max-w-2xl space-y-3">
          <Card title={t.arrivalsByGate}>
            <BarList data={(stats.data?.by_gate ?? []).map((g) => ({ label: g.gate, value: g.count }))} unit={t.peopleUnit} />
          </Card>
          <p className="text-xs text-b2b-muted">{t.statsNote}</p>
        </div>
      ),
    },
    {
      id: 'offline',
      label: t.tabs.offline,
      badge: pending || undefined,
      render: () => (
        <Card
          className="max-w-2xl"
          title={
            <span className="flex items-center gap-2">
              {online ? <Wifi className="size-4 text-emerald-700" /> : <CloudOff className="size-4 text-red-600" />} {t.offlineTitle} · {online ? t.online : t.offline}
            </span>
          }
        >
          <p className="text-sm text-b2b-muted">{t.offlineIntro}</p>
          <p className="mt-3 text-sm" data-testid="pack-info">
            {pack
              ? packUsable(pack)
                ? t.packInfo(fmt.num(pack.tickets.length), fmt.dateTime(pack.generated_at), fmt.dateTime(pack.valid_until))
                : t.packExpired
              : t.noPack}
          </p>
          {packError && <p className="mt-2 text-sm text-red-600">{packError}</p>}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button variant="ink" disabled={!online || packBusy} onClick={() => void downloadPack()}>
              <RefreshCw className="size-4" /> {packBusy ? t.downloading : pack ? t.refreshPack : t.downloadPack}
            </Button>
            {pack && !pending && <Button onClick={() => void removePack()}>{t.removePack}</Button>}
          </div>
          <div className="mt-4 border-t border-b2b-line pt-3 text-sm">
            <p className={pending ? 'font-semibold text-amber-700' : 'text-b2b-muted'} data-testid="pending-scans">
              {pending ? t.pending(pending) : t.allSynced}
            </p>
            {syncMsg && <p className="mt-1 text-b2b-muted">{syncMsg}</p>}
            {!!pending && (
              <Button className="mt-2" disabled={!online || syncing} onClick={() => void sync()}>
                {syncing ? t.syncing : t.syncNow}
              </Button>
            )}
          </div>
        </Card>
      ),
    },
    {
      id: 'history',
      label: t.tabs.history,
      badge: conflicts.length || undefined,
      render: () => (
        <div className="grid gap-6 lg:grid-cols-2">
          <Card title={t.gateHistory}>
            {!log.length ? (
              <p className="text-sm text-b2b-muted">{t.noScans}</p>
            ) : (
              <ul className="divide-y divide-b2b-line text-sm">
                {log.map((l, i) => (
                  <li key={i} className="flex justify-between gap-3 py-2">
                    <span className={l.ok ? 'font-semibold text-emerald-700' : 'font-semibold text-red-600'}>
                      {l.ok ? '✓' : '✕'} {l.text}
                    </span>
                    <span className="shrink-0 text-xs text-b2b-muted">{new Date(l.at).toLocaleTimeString(localeTag())}</span>
                  </li>
                ))}
              </ul>
            )}
          </Card>
          {!!conflicts.length && (
            <Card title={t.conflictsTitle}>
              <p className="text-sm text-b2b-muted">{t.conflictsBody}</p>
              <ul className="mt-3 space-y-1 text-sm">
                {conflicts.map((c) => (
                  <li key={c.client_id} className="font-semibold text-red-600">
                    {c.reason === 'DUPLICATE' && c.ticket
                      ? t.conflictItem(c.ticket.holder_name, c.ticket.gate ?? '-', c.ticket.checked_in_at ? fmt.dateTime(c.ticket.checked_in_at) : '')
                      : `${c.ticket?.holder_name ?? t.ticket} — ${REASON[c.reason ?? 'INVALID']}`}
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
      ),
    },
  ];
  return (
    <div>
      <PageHeader
        title={ev?.title ? t.eventTitle(ev.title) : t.title}
        subtitle={t.subtitle}
        actions={
          <span className="inline-flex items-center gap-2 border border-b2b-line px-3 py-1.5 text-xs font-bold" role="status">
            {online ? <Wifi className="size-4 text-emerald-700" aria-hidden /> : <CloudOff className="size-4 text-red-600" aria-hidden />} {online ? t.online : t.offline}
          </span>
        }
      />
      <div className="mb-6 grid max-w-xl grid-cols-2 gap-4">
        <Stat label={t.sold} value={fmt.num(stats.data?.sold)} />
        <Stat label={t.entered} value={fmt.num(stats.data?.checked_in)} hint={stats.data?.sold ? `${Math.round((stats.data.checked_in / stats.data.sold) * 100)}%` : undefined} />
      </div>
      {!!conflicts.length && tab !== 'history' && (
        <div className="mb-5 flex flex-wrap items-center justify-between gap-3 border border-red-500/60 bg-red-500/10 p-3 text-sm text-b2b-ink" role="alert">
          <span className="font-semibold">{t.tabs.conflictBanner(conflicts.length)}</span>
          <Button variant="ink" size="sm" onClick={() => setTab('history')}>
            {t.tabs.conflictGo}
          </Button>
        </div>
      )}
      <Tabs label={t.tabs.aria} value={tab} onChange={(v, o) => setTab(v as CheckinTab, undefined, o)} tabs={tabs} />
    </div>
  );
}
