import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { Button, Card, Field, InfoTip, Input, Stat, toast } from '@/components/ui';
import { useDict } from '@/lib/i18n';

// Pengaturan saweran Saweria per organisasi (#51) + ringkasan saweran siaran & tautan overlay OBS. Dana tidak melewati RAVE.

interface SaweriaSettings {
  configured: boolean;
  donation_url: string;
  is_enabled: boolean;
  min_amount_idr: number;
  webhook_url: string | null;
  stream_key_hint: string | null;
  global_enabled: boolean;
}
interface TipSummary {
  tips: number;
  donors: number;
  total_idr: number;
  overlay_url: string;
}

function CopyRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const t = useDict('live').saweria;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      toast.success(t.copied);
    } catch {
      toast.error(t.copy);
    }
  };
  return (
    <div>
      <p className="mb-1 text-xs font-bold text-b2b-muted">{label}</p>
      <div className="flex items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-none border border-b2b-line bg-b2b-bg px-3 py-2 font-mono text-xs">{value}</code>
        <button onClick={copy} aria-label={`${t.copy} ${label}`} className="grid size-9 place-items-center rounded-none border border-b2b-line hover:border-b2b-ink">
          <Copy className="size-4" />
        </button>
      </div>
      {hint && <InfoTip label={label} className="mt-1">{hint}</InfoTip>}
    </div>
  );
}

/** Panel pengaturan di halaman detail siaran (org aktif). `streamId` memunculkan ringkasan & overlay untuk siaran itu. */
export function SaweriaPanel({ orgId, streamId, live, ended }: { orgId: string; streamId: string; live: boolean; ended: boolean }) {
  const t = useDict('live').saweria;
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['saweria', orgId], queryFn: () => api<SaweriaSettings>('/v1/live/studio/saweria', { query: { org_id: orgId } }) });
  const tips = useQuery({
    queryKey: ['saweria-tips', streamId],
    queryFn: () => api<TipSummary>(`/v1/live/studio/streams/${streamId}/tips`),
    enabled: !!q.data?.configured,
    refetchInterval: live ? 15_000 : false,
  });
  const [url, setUrl] = useState('');
  const [key, setKey] = useState('');
  const [min, setMin] = useState('5000');
  const [on, setOn] = useState(true);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!q.data) return;
    setUrl(q.data.donation_url);
    setMin(String(q.data.min_amount_idr));
    setOn(q.data.configured ? q.data.is_enabled : true);
  }, [q.data]);

  if (!q.data) return null;
  const s = q.data;

  async function save() {
    setBusy(true);
    try {
      await api('/v1/live/studio/saweria', {
        method: 'PUT',
        body: { org_id: orgId, donation_url: url.trim(), stream_key: key.trim() || undefined, is_enabled: on, min_amount_idr: Math.max(0, Math.round(Number(min) || 0)) },
      });
      setKey('');
      toast.success(t.saved);
      qc.invalidateQueries({ queryKey: ['saweria', orgId] });
      qc.invalidateQueries({ queryKey: ['saweria-tips', streamId] });
      qc.invalidateQueries({ queryKey: ['live-stream', streamId] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }
  async function sendTest() {
    setBusy(true);
    try {
      await api('/v1/live/studio/saweria/test', { method: 'POST', body: { org_id: orgId } });
      toast.success(t.testSent);
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title={t.panelTitle}>
      <p className="mb-4 text-sm text-b2b-muted">{t.panelIntro}</p>
      {!s.global_enabled && <p className="mb-4 border-l-4 border-amber-500 bg-amber-500/10 px-3 py-2 text-sm">{t.globalOff}</p>}
      <div className="space-y-4">
        <Field label={t.urlLabel}>
          <Input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={t.urlPlaceholder} inputMode="url" />
        </Field>
        <Field label={t.keyLabel} hint={s.stream_key_hint ? t.keySaved(s.stream_key_hint) : t.keyHelp} hintMode="inline">
          <Input value={key} onChange={(e) => setKey(e.target.value)} type="password" autoComplete="off" />
        </Field>
        <Field label={t.minLabel}>
          <Input value={min} onChange={(e) => setMin(e.target.value.replace(/\D/g, ''))} inputMode="numeric" />
        </Field>
        <label className="flex items-center gap-2 text-sm font-bold">
          <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} /> {t.enabledLabel}
        </label>
        <div className="flex flex-wrap gap-2">
          <Button onClick={save} disabled={busy || !url.trim()}>
            {t.save}
          </Button>
          <Button variant="outline-ink" onClick={sendTest} disabled={busy || !s.configured || !live}>
            {t.test}
          </Button>
        </div>
        {s.webhook_url && <CopyRow label={t.webhookLabel} value={s.webhook_url} hint={t.webhookHelp} />}
        {s.configured && tips.data && (
          <>
            <CopyRow label={t.overlayTitle} value={tips.data.overlay_url} hint={t.overlayHelp} />
            {(ended || tips.data.tips > 0) && (
              <div>
                <p className="mb-2 text-xs font-bold text-b2b-muted">{t.summaryTitle}</p>
                <div className="grid grid-cols-3 gap-2">
                  <Stat label={t.summaryTips} value={fmt.num(tips.data.tips)} />
                  <Stat label={t.summaryDonors} value={fmt.num(tips.data.donors)} />
                  <Stat label={t.summaryTotal} value={fmt.idr(tips.data.total_idr)} />
                </div>
                <p className="mt-1 text-xs text-b2b-muted">{t.summaryNote}</p>
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}
