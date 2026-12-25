import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Gauge, RefreshCw } from 'lucide-react';
import { api, ApiError, fmt } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import { capacityView, hasNumbers, refreshOutcome, visiblePrefixes } from '@/lib/s3Capacity';
import type { S3Usage, StorageOverview } from '@/lib/types';
import { Badge, InfoTip, toast } from '@/components/ui';
import { fmtBytes, UsageBar, WriteButton } from './Platform';

/** Kapasitas bucket S3 (#38) di kartu Bucket S3. Data dari overview storage (cache yang sama dengan halaman); hitung dilakukan job latar, bukan saat dibuka. */
export function S3Capacity() {
  const t = useDict('admin').integrations.storage.panel.capacity;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['platform-storage'], queryFn: () => api<StorageOverview>('/v1/admin/platform/storage'), refetchInterval: 30_000 });
  const [busy, setBusy] = useState(false);
  const list = q.data?.s3 ?? [];
  const measuring = q.data?.s3_measuring === true;
  if (!list.length) return null;

  async function refresh() {
    setBusy(true);
    try {
      await api('/v1/admin/platform/storage/s3/usage/refresh', { method: 'POST', body: {} });
      toast.success(t.started);
    } catch (e) {
      if (e instanceof ApiError) {
        const o = refreshOutcome(e.status, e.problem);
        if (o.kind === 'notS3') toast.error(t.notS3);
        else if (o.kind === 'wait') toast.error(o.seconds ? t.wait(o.seconds) : t.running);
        else toast.error(e);
      } else toast.error(e);
    } finally {
      setBusy(false);
      qc.invalidateQueries({ queryKey: ['platform-storage'] });
    }
  }

  return (
    <section aria-labelledby="s3cap-title" className="mb-5 border border-b2b-line p-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 id="s3cap-title" className="flex items-center gap-1.5 text-sm font-bold">
          <Gauge className="size-4" aria-hidden /> {t.title}
          <InfoTip label={t.title}>{t.tip}</InfoTip>
        </h3>
        <WriteButton size="sm" variant="outline-ink" icon={<RefreshCw className={measuring || busy ? 'size-4 animate-spin motion-reduce:animate-none' : 'size-4'} />} loading={busy} disabled={measuring} onClick={refresh}>
          {measuring ? t.measuring : t.refresh}
        </WriteButton>
      </div>
      <div className="mt-3 space-y-4">
        {list.map((u) => (
          <Usage key={`${u.endpoint_host}|${u.bucket}`} u={u} multi={list.length > 1} />
        ))}
      </div>
    </section>
  );
}

function Usage({ u, multi }: { u: S3Usage; multi: boolean }) {
  const t = useDict('admin').integrations.storage.panel.capacity;
  const view = capacityView(u);
  const numbers = hasNumbers(u);
  const prefixes = visiblePrefixes(u);
  const lower = u.partial ? '≥ ' : '';
  return (
    <div className="space-y-3">
      {multi && <p className="font-mono text-xs break-all text-b2b-muted">{u.bucket} · {u.endpoint_host} · {u.services.join(', ')}</p>}

      {view === 'never' && <p className="text-sm text-b2b-muted">{t.never}</p>}
      {view === 'denied' && (
        <p role="status" className="flex items-start gap-2 border border-amber-500/30 bg-amber-500/10 p-3 text-sm text-amber-800">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            <strong>{t.denied}</strong> {t.deniedHint}
            {numbers && <> {t.staleNote(fmt.dateTime(u.last_ok_at))}</>}
          </span>
        </p>
      )}
      {view === 'error' && (
        <p role="status" className="flex items-start gap-2 border border-red-500/30 bg-red-500/5 p-3 text-sm text-red-700">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            <strong>{t.error}</strong> {u.error ?? ''}
            {numbers && <> {t.staleNote(fmt.dateTime(u.last_ok_at))}</>}
          </span>
        </p>
      )}

      {numbers && (
        <>
          <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
            <span className="text-2xl font-black tabular-nums">{lower}{fmtBytes(u.used_bytes)}</span>
            <span className="text-sm text-b2b-muted">{t.objects(fmt.num(u.objects))}</span>
            {u.partial && (
              <Badge tone="amber">
                {t.partial}
                <InfoTip label={t.partial}>{t.partialTip}</InfoTip>
              </Badge>
            )}
            {u.over_warn && (
              <Badge tone="red">
                <AlertTriangle className="size-3.5" aria-hidden /> {t.overWarn(u.warn_pct)}
              </Badge>
            )}
          </div>
          {u.quota_bytes != null && u.used_pct != null ? (
            <div>
              <UsageBar value={u.used_pct} warn={u.warn_pct} critical={u.over_warn} label={t.ofQuota(fmtBytes(u.quota_bytes, 0))} />
            </div>
          ) : (
            <p className="text-sm text-b2b-muted">
              {t.noQuota} {t.noQuotaHint}{' '}
              <Link to="?tab=settings" className="font-semibold underline">
                {t.openSettings}
              </Link>
            </p>
          )}
          {prefixes.length > 0 && (
            <div>
              <h4 className="mb-1 text-xs font-bold tracking-[0.14em] text-b2b-muted uppercase">{t.byPrefix}</h4>
              <ul className="divide-y divide-b2b-line border border-b2b-line text-sm">
                {prefixes.map((p) => (
                  <li key={p.prefix} className="flex items-center justify-between gap-3 px-3 py-1.5">
                    <span className="font-mono">{p.prefix === 'other' ? t.other : p.prefix}</span>
                    <span className="tabular-nums text-b2b-muted">
                      {fmtBytes(p.bytes)} · {t.objects(fmt.num(p.objects))}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}

      {u.measured_at && (
        <p className="text-xs text-b2b-muted">
          {t.measuredAt(fmt.dateTime(u.measured_at))}
          {u.duration_ms != null && ` · ${t.duration(u.duration_ms >= 1000 ? `${(u.duration_ms / 1000).toFixed(1)} s` : `${u.duration_ms} ms`)}`}
        </p>
      )}
    </div>
  );
}
