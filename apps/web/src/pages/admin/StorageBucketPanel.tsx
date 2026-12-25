import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, CircleHelp, Eye, EyeOff, HardDrive, KeyRound, PlugZap, RotateCcw, Send, Cloud } from 'lucide-react';
import { INTEGRATION_PROVIDERS, type IntegrationField } from '@rave/domain/integrations';
import { api, ApiError, fmt } from '@/lib/api';
import { useDict } from '@/lib/i18n';
import { storageBadge, type StorageBadgeKind } from '@/lib/storageBadge';
import { Badge, Button, Card, confirmDialog, cx, Field, InfoTip, Input, Select, Tabs, Textarea, toast, useTabParam } from '@/components/ui';
import { QueryState } from '@/components/b2b/common';
import { S3Capacity } from './StorageCapacity';
import { IntegrationHistory, StorageMigration, StorageStatus, StorageTestResult, useIntegrations, type IntegrationView, type StorageTest } from './PlatformIntegrations';

/** Gaya lencana status penyimpanan (ikon + teks + warna) — dipakai kartu bucket dan kepala tab ini. */
export const BADGE_STYLE: Record<StorageBadgeKind, { tone: 'green' | 'amber' | 'red' | 'neutral'; Icon: typeof Cloud }> = {
  s3_ok: { tone: 'green', Icon: CheckCircle2 },
  s3_restart: { tone: 'amber', Icon: AlertTriangle },
  s3_untested: { tone: 'amber', Icon: AlertTriangle },
  fallback: { tone: 'red', Icon: AlertTriangle },
  local: { tone: 'neutral', Icon: HardDrive },
  local_fixed: { tone: 'neutral', Icon: HardDrive },
  unknown: { tone: 'neutral', Icon: CircleHelp },
};

type Mode = 'local' | 's3';
const VIEWS = ['config', 'test', 'history'] as const;
type View = (typeof VIEWS)[number];
const S3 = INTEGRATION_PROVIDERS.storage.s3!;
const field = (k: string) => S3.fields.find((f) => f.key === k)!;
const GROUPS: { id: 'groupConn' | 'groupBucket' | 'groupCred'; keys: string[] }[] = [
  { id: 'groupConn', keys: ['S3_ENDPOINT', 'S3_REGION', 'S3_PATH_STYLE'] },
  { id: 'groupBucket', keys: ['S3_BUCKET', 'S3_PUBLIC_ENDPOINT', 'S3_PRESIGN_TTL_S'] },
  { id: 'groupCred', keys: ['S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'] },
];

/** Tab "Bucket S3" di Infrastruktur → Storage: varian khusus storage (bukan panel integrasi generik). API sama (`/integrations/storage`). */
export function StorageBucketPanel() {
  const q = useIntegrations();
  const v = q.data?.data.find((x) => x.kind === 'storage');
  return <QueryState q={q}>{v && v.storage && <Panel view={v} />}</QueryState>;
}

function Panel({ view }: { view: IntegrationView }) {
  const t = useDict('admin').integrations;
  const ts = t.storage;
  const p = ts.panel;
  const tb = useDict('admin').storage.badge;
  const qc = useQueryClient();
  const cancelLabel = useDict('common').ui.cancel;
  const info = view.storage!;
  const savedMode = (): Mode => ((view.source === 'dashboard' ? view.provider : view.env.provider) === 's3' ? 's3' : 'local');
  const [mode, setMode] = useState<Mode>(savedMode);
  const [config, setConfig] = useState<Record<string, string>>(view.config);
  const [secrets, setSecrets] = useState<Record<string, string | null | undefined>>({});
  const [editing, setEditing] = useState<Record<string, boolean>>({});
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'' | 'save' | 'test' | 'reset'>('');
  const [test, setTest] = useState<StorageTest | null>(null);
  const [sub, setSub] = useTabParam<View>('view', VIEWS, 'config');

  useEffect(() => {
    setMode(savedMode());
    setConfig(view.config);
    setSecrets({});
    setEditing({});
    setErrors({});
  }, [view.updated_at, view.source]); // eslint-disable-line react-hooks/exhaustive-deps

  const val = (f: IntegrationField) => config[f.key] ?? f.default ?? '';
  const savedS3 = view.source === 'dashboard' && view.provider === 's3';
  const dirty = useMemo(() => {
    if (mode === 'local') return savedMode() !== 'local' || (view.source === 'dashboard' && view.provider !== 'local');
    if (!savedS3) return true;
    if (Object.values(secrets).some((x) => x !== undefined)) return true;
    return S3.fields.some((f) => f.type !== 'secret' && (view.config[f.key] ?? f.default ?? '') !== (config[f.key] ?? f.default ?? ''));
  }, [mode, view, config, secrets, savedS3]); // eslint-disable-line react-hooks/exhaustive-deps

  const badge = storageBadge('uploads', { active: info.active, pending_restart: info.pending_restart, last_test: view.last_test });
  const { tone, Icon } = BADGE_STYLE[badge.kind];
  const a = info.active.catalog;

  async function save() {
    setBusy('save');
    setErrors({});
    try {
      const cfg: Record<string, string> = {};
      const sec: Record<string, string | null> = {};
      if (mode === 's3') {
        for (const f of S3.fields) if (f.type !== 'secret') cfg[f.key] = val(f);
        for (const [k, x] of Object.entries(secrets)) if (x !== undefined) sec[k] = x;
      }
      await api('/v1/admin/platform/integrations/storage', { method: 'PUT', body: { provider: mode, config: cfg, secrets: sec, reason } });
      toast.success(ts.savedRestart);
      setReason('');
      setTest(null);
      qc.invalidateQueries({ queryKey: ['platform-integrations'] });
    } catch (e) {
      if (e instanceof ApiError && e.problem.errors) setErrors(Object.fromEntries(e.problem.errors.map((x) => [x.path, x.message])));
      toast.error(e);
    } finally {
      setBusy('');
    }
  }
  async function runTest() {
    setBusy('test');
    setTest(null);
    try {
      setTest(await api<StorageTest>('/v1/admin/platform/integrations/storage/test', { method: 'POST', body: {} }));
      qc.invalidateQueries({ queryKey: ['platform-integrations'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy('');
    }
  }
  async function resetToEnv() {
    if (!(await confirmDialog({ title: p.resetLabel, body: p.resetBody, confirmLabel: p.resetLabel, cancelLabel, danger: true }))) return;
    setBusy('reset');
    try {
      await api('/v1/admin/platform/integrations/storage', { method: 'DELETE', body: { reason: reason.trim().length >= 5 ? reason : t.resetReason } });
      toast.success(t.resetDone);
      qc.invalidateQueries({ queryKey: ['platform-integrations'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy('');
    }
  }

  const secretField = (f: IntegrationField) => {
    const stored = savedS3 ? view.secrets[f.key] : null;
    const pending = secrets[f.key];
    const showInput = !stored || editing[f.key] || pending === null;
    return (
      <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={f.hint} error={errors[f.key]}>
        {stored && !showInput ? (
          <div className="flex items-center gap-2">
            <span className="flex h-10 min-w-0 flex-1 items-center gap-2 border border-b2b-line bg-b2b-card px-3 font-mono text-sm">
              <KeyRound className="size-4 shrink-0 text-b2b-muted" /> <span className="truncate">{stored}</span>
            </span>
            <Button size="sm" variant="outline-ink" onClick={() => setEditing({ ...editing, [f.key]: true })}>
              {t.replace}
            </Button>
          </div>
        ) : (
          <div className="relative">
            <Input type={reveal[f.key] ? 'text' : 'password'} autoComplete="new-password" spellCheck={false} value={typeof pending === 'string' ? pending : ''} onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })} placeholder={stored ? t.keepPlaceholder : (f.placeholder ?? '')} className="pr-10 font-mono" />
            <button type="button" onClick={() => setReveal({ ...reveal, [f.key]: !reveal[f.key] })} className="absolute top-1/2 right-2 -translate-y-1/2 p-1 text-b2b-muted hover:text-b2b-ink" aria-label={t.toggleReveal}>
              {reveal[f.key] ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
            </button>
          </div>
        )}
      </Field>
    );
  };
  const plainField = (f: IntegrationField) =>
    f.type === 'select' ? (
      <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={f.hint} error={errors[f.key]}>
        <Select value={val(f)} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}>
          {f.options!.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </Select>
      </Field>
    ) : (
      <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={f.hint} error={errors[f.key]}>
        <Input type={f.type === 'url' ? 'url' : 'text'} value={val(f)} placeholder={f.placeholder} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
      </Field>
    );

  const config_ = (
    <div className="space-y-5">
      <StorageStatus info={info} />
      <StorageMigration info={info} provider={mode} dirty={dirty} />

      <fieldset>
        <legend className="mb-2 flex items-center gap-1.5 text-sm font-bold">
          {p.modeLabel}
          <InfoTip label={p.modeLabel}>{p.modeTip}</InfoTip>
        </legend>
        <div role="radiogroup" aria-label={p.modeLabel} className="inline-flex max-w-full border-2 border-b2b-ink">
          {(['local', 's3'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={mode === m}
              onClick={() => (setMode(m), setErrors({}))}
              className={cx('flex min-h-11 items-center gap-2 px-4 text-sm font-bold transition focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-rave-primary', mode === m ? 'bg-b2b-ink text-b2b-on-ink' : 'bg-b2b-card text-b2b-ink hover:bg-b2b-ink/5')}
            >
              {m === 'local' ? <HardDrive className="size-4" aria-hidden /> : <Cloud className="size-4" aria-hidden />}
              {m === 'local' ? p.modeLocal : p.modeS3}
            </button>
          ))}
        </div>
      </fieldset>

      {mode === 'local' && !dirty && (
        <div className="border border-dashed border-b2b-line px-6 py-8 text-center">
          <HardDrive className="mx-auto size-8 text-b2b-muted" aria-hidden />
          <h3 className="mt-3 font-bold">{p.emptyTitle}</h3>
          <p className="mx-auto mt-1 max-w-md text-sm text-b2b-muted">{p.emptyBody}</p>
          <Button className="mt-4" variant="outline-ink" icon={<Cloud className="size-4" />} onClick={() => setMode('s3')}>
            {p.emptyAction}
          </Button>
        </div>
      )}

      {mode === 's3' && (
        <div className="space-y-5">
          <div className="flex items-center gap-1.5 text-sm font-bold">
            {p.guideLabel}
            <InfoTip label={p.guideLabel}>{p.guide}</InfoTip>
          </div>
          {view.secrets_unreadable && (
            <p className="flex items-start gap-2 border border-red-500/30 bg-red-500/5 p-3 text-sm text-red-700">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {t.unreadable}
            </p>
          )}
          {GROUPS.map((g) => (
            <fieldset key={g.id} className="border border-b2b-line p-4">
              <legend className="px-1 text-xs font-bold tracking-[0.14em] text-b2b-muted uppercase">{p[g.id]}</legend>
              <div className="grid gap-4 md:grid-cols-2">{g.keys.map((k) => (field(k).type === 'secret' ? secretField(field(k)) : plainField(field(k))))}</div>
            </fieldset>
          ))}
        </div>
      )}

      {(dirty || view.source === 'dashboard') && (
        <div className="grid gap-3 border-t border-b2b-line pt-5 md:grid-cols-[1fr_auto] md:items-end">
          <Field label={t.reason} hint={t.reasonHint}>
            <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.reasonPlaceholder} />
          </Field>
          <div className="flex flex-wrap gap-2 md:justify-end">
            {view.source === 'dashboard' && (
              <Button variant="ghost" icon={<RotateCcw className="size-4" />} loading={busy === 'reset'} onClick={resetToEnv}>
                {p.resetLabel}
              </Button>
            )}
            <Button variant="ink" loading={busy === 'save'} disabled={!dirty || reason.trim().length < 5} onClick={save}>
              {t.save}
            </Button>
          </div>
        </div>
      )}
      {view.updated_at && <p className="text-xs text-b2b-muted">{t.updated(fmt.dateTime(view.updated_at), view.updated_by ?? '—')}</p>}
    </div>
  );

  const canTest = savedS3 && !dirty;
  const testTab = (
    <div className="border border-dashed border-b2b-line p-4">
      <p className="flex items-center gap-2 text-sm font-bold">
        <PlugZap className="size-4" /> {ts.testTitle}
      </p>
      {!canTest ? (
        <p className="mt-1 text-sm text-b2b-muted">{dirty && savedS3 ? t.saveFirst : p.testNeedsS3}</p>
      ) : (
        <div className="mt-3">
          <Button variant="outline-ink" icon={<Send className="size-4" />} loading={busy === 'test'} onClick={runTest}>
            {ts.testButton}
          </Button>
        </div>
      )}
      {test && <StorageTestResult r={test} />}
    </div>
  );

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          <Cloud className="size-4" /> {p.title}
          <Badge tone={tone}>
            <Icon className="size-3.5 shrink-0" aria-hidden /> {tb[badge.kind]}
          </Badge>
        </span>
      }
    >
      {badge.kind.startsWith('s3') && a?.bucket && a.endpoint_host && <p className="-mt-2 mb-4 font-mono text-xs break-all text-b2b-muted">{p.connected(a.bucket, a.endpoint_host, a.region)}</p>}
      {badge.kind.startsWith('s3') && <S3Capacity />}
      <Tabs
        label={t.viewsAria(p.title)}
        value={sub}
        onChange={(id, o) => setSub(id as View, undefined, o)}
        tabs={[
          { id: 'config', label: p.views.config, keepMounted: true, render: () => config_ },
          { id: 'test', label: p.views.test, keepMounted: true, render: () => testTab },
          { id: 'history', label: p.views.history, render: () => <IntegrationHistory kind="storage" /> },
        ]}
      />
    </Card>
  );
}
