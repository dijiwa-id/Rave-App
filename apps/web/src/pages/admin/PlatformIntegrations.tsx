import { useEffect, useId, useMemo, useState, type ComponentType } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { integrationHome } from '@/lib/adminHomes';
import { useHomeLabel } from './SettingsFinder';
import { AlertTriangle, CheckCircle2, Copy, CreditCard, Eye, EyeOff, ExternalLink, HardDrive, KeyRound, LayoutGrid, LogIn, Mail, MessageCircle, PlugZap, Wand2, RotateCcw, Send, XCircle } from 'lucide-react';
import { INTEGRATION_PROVIDERS, type IntegrationField, type IntegrationKind } from '@rave/domain/integrations';
import { api, ApiError, fmt } from '@/lib/api';
import { useDict, useLocale } from '@/lib/i18n';
import { useAuth } from '@/stores/auth';
import { Badge, Button, Card, cx, Field, Input, PageHeader, Select, Tabs, Textarea, toast, useTabParam, type TabDef } from '@/components/ui';
import { Empty, QueryState, Table } from '@/components/b2b/common';

/**
 * Platform → Integrasi (khusus Super Admin): email (OTP & notifikasi), payment gateway, dan login sosial.
 * Rahasia tidak pernah dikirim kembali ke browser — hanya ••••1234; kolom kosong = pertahankan nilai tersimpan.
 */

export interface IntegrationView {
  kind: IntegrationKind;
  source: 'dashboard' | 'env';
  provider: string | null;
  config: Record<string, string>;
  secrets: Record<string, string | null>;
  secrets_unreadable: boolean;
  env: { provider: string; from?: string | null; mode?: string | null };
  updated_by: string | null;
  updated_at: string | null;
  last_test: { at: string; ok: boolean; message: string } | null;
  storage?: StorageInfo;
}
export interface StorageService {
  service: string;
  driver: 'local' | 's3';
  source: 'dashboard' | 'env';
  fallback_reason?: string;
  bucket?: string;
  endpoint_host?: string;
  region?: string;
  path_style?: boolean;
  started_at: string;
}
export interface StorageInfo {
  applies: 'after_restart';
  services: string[];
  configured_driver: 'local' | 's3';
  active: Record<string, StorageService | null>;
  pending_restart: boolean | null;
  transition: 'local_to_s3' | 's3_to_local' | 's3_changed' | null;
  checklist: { id: string; text: string; text_en: string }[];
}
export interface StorageTest {
  ok: boolean;
  failed_step: 'put' | 'head' | 'get' | 'delete' | 'presign' | null;
  steps: { step: string; ok: boolean; ms: number; message: string; message_en?: string }[];
  message: string;
  message_en?: string;
}
interface IntegrationsResponse {
  data: IntegrationView[];
  history: { kind: string; provider: string; changed: string[]; reason: string; actor_name: string | null; at: string }[];
  webhook_url: string;
  whatsapp_webhook_url?: string;
  oauth_redirects?: Record<string, string>;
}

const ICON: Record<IntegrationKind, ComponentType<{ className?: string }>> = { email: Mail, whatsapp: MessageCircle, payment: CreditCard, social: LogIn, storage: HardDrive };

const KINDS = ['email', 'whatsapp', 'payment', 'social', 'storage'] as const satisfies readonly IntegrationKind[];
const VIEWS = ['settings', 'test', 'history'] as const;
type View = (typeof VIEWS)[number];
type HistoryRow = IntegrationsResponse['history'][number];

export const useIntegrations = () => useQuery({ queryKey: ['platform-integrations'], queryFn: () => api<IntegrationsResponse>('/v1/admin/platform/integrations') });

/**
 * Panel satu integrasi (status, form, uji koneksi, riwayat) — di-embed di rumah kategorinya (Storage, Keuangan,
 * Keamanan, Notifikasi). Satu implementasi untuk semua jenis; query sama dengan halaman ringkasan.
 */
export function IntegrationPanel({ kind }: { kind: IntegrationKind }) {
  const q = useIntegrations();
  const v = q.data?.data.find((x) => x.kind === kind);
  return (
    <QueryState q={q}>
      {q.data && v && <IntegrationCard view={v} webhookUrl={q.data.webhook_url} waWebhookUrl={q.data.whatsapp_webhook_url ?? ''} oauthRedirects={q.data.oauth_redirects ?? {}} />}
    </QueryState>
  );
}

/** Isi tab "Integrasi" sebuah halaman layanan: satu jenis → panelnya; beberapa → sub-tab per jenis (`?kind=`). */
export function IntegrationsTab({ kinds }: { kinds: readonly IntegrationKind[] }) {
  const t = useDict('admin').integrations;
  const [kind, setKind] = useTabParam<IntegrationKind>('kind', kinds, kinds[0]!);
  if (kinds.length === 1) return <IntegrationPanel kind={kinds[0]!} />;
  return (
    <Tabs
      label={t.tabsAria}
      value={kind}
      onChange={(id, o) => setKind(id as IntegrationKind, { view: null }, o)}
      tabs={kinds.map<TabDef>((k) => ({ id: k, label: t.tabs[k], keepMounted: true, render: () => <IntegrationPanel kind={k} /> }))}
    />
  );
}

/**
 * Platform → Integrasi (khusus Super Admin): RINGKASAN status semua integrasi. Pengaturannya ada di halaman kategori
 * masing-masing (lihat lib/adminHomes.ts). Tautan lama `?tab=<jenis>` dialihkan ke rumah barunya.
 */
export function PlatformIntegrations() {
  const t = useDict('admin').integrations;
  const [params] = useSearchParams();
  const old = params.get('tab') as IntegrationKind | null;
  const q = useIntegrations();
  if (old && (KINDS as readonly string[]).includes(old)) {
    const view = params.get('view');
    const to = integrationHome(old).to;
    return <Navigate to={view && view !== 'settings' ? `${to}${to.includes('?') ? '&' : '?'}view=${encodeURIComponent(view)}` : to} replace />;
  }
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <QueryState q={q}>{q.data && <Overview data={q.data} />}</QueryState>
    </div>
  );
}

/** Ringkasan: kartu status singkat tiap integrasi (provider, sumber konfigurasi, hasil uji terakhir) + tautan ke tabnya. */
function Overview({ data }: { data: IntegrationsResponse }) {
  const t = useDict('admin').integrations;
  const homeLabel = useHomeLabel();
  return (
    <div className="space-y-6">
      <ul className="grid gap-4 md:grid-cols-2">
        {data.data.map((v) => {
          const Icon = ICON[v.kind];
          const providerId = v.provider ?? v.env.provider;
          const def = INTEGRATION_PROVIDERS[v.kind][providerId];
          const lt = v.last_test;
          return (
            <li key={v.kind} className="min-w-0">
              <Card
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <Icon className="size-4" /> {t.kind[v.kind]}
                  </span>
                }
              >
                <dl className="space-y-2 text-sm">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-b2b-muted">{t.provider}</dt>
                    <dd className="flex flex-wrap items-center gap-2 font-semibold">
                      {def?.label ?? providerId}
                      {def?.inert && v.kind !== 'storage' && <Badge tone="amber">{t.overviewInert}</Badge>}
                    </dd>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-b2b-muted">{t.overviewStatus}</dt>
                    <dd>{v.source === 'dashboard' ? <Badge tone="green">{t.sourceDashboard}</Badge> : <Badge tone="neutral">{t.sourceEnv(v.env.provider)}</Badge>}</dd>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <dt className="text-b2b-muted">{t.overviewLastTest}</dt>
                    <dd className="text-right">
                      {lt ? (
                        <span className="flex flex-wrap items-center justify-end gap-2">
                          <Badge tone={lt.ok ? 'green' : 'red'}>{lt.ok ? t.lastTestOk : t.lastTestFail}</Badge>
                          <span className="text-xs text-b2b-muted">{fmt.dateTime(lt.at)}</span>
                        </span>
                      ) : (
                        <span className="text-b2b-muted">{t.overviewNoTest}</span>
                      )}
                    </dd>
                  </div>
                </dl>
                {v.storage && <StorageSummary info={v.storage} />}
                {v.secrets_unreadable && <p className="mt-3 text-sm text-red-700">{t.unreadable}</p>}
                <Link to={integrationHome(v.kind).to} className="mt-4 inline-flex min-h-11 items-center gap-1 text-sm font-bold text-b2b-ink underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-b2b-ink">
                  {t.overviewOpen(homeLabel(integrationHome(v.kind)))} <span aria-hidden>→</span>
                </Link>
              </Card>
            </li>
          );
        })}
      </ul>
      {data.history.length > 0 && (
        <Card title={<span className="flex items-center gap-2"><LayoutGrid className="size-4" /> {t.history}</span>}>
          <HistoryList rows={data.history} />
        </Card>
      )}
    </div>
  );
}

function HistoryList({ rows }: { rows: HistoryRow[] }) {
  const t = useDict('admin').integrations;
  return (
    <ul className="divide-y divide-b2b-line text-sm">
      {rows.map((h, i) => (
        <li key={i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 py-2.5">
          <span className="text-xs whitespace-nowrap text-b2b-muted">{fmt.dateTime(h.at)}</span>
          <Badge tone="neutral">{t.kind[h.kind as IntegrationKind] ?? h.kind}</Badge>
          <span className="font-semibold">{h.provider}</span>
          {h.changed.length > 0 && <span className="font-mono text-xs text-b2b-muted">{h.changed.join(', ')}</span>}
          <span className="min-w-0 flex-1 text-b2b-muted italic">“{h.reason}”</span>
          <span className="text-xs text-b2b-muted">{h.actor_name}</span>
        </li>
      ))}
    </ul>
  );
}

/** Sub-tab Riwayat: perubahan satu integrasi (filter `kind=` di server). */
export function IntegrationHistory({ kind }: { kind: IntegrationKind }) {
  const t = useDict('admin').integrations;
  const [limit, setLimit] = useState(10);
  const q = useQuery({
    queryKey: ['platform-integrations', 'history', kind, limit],
    queryFn: () => api<{ data: HistoryRow[] }>('/v1/admin/platform/integrations/history', { query: { kind, limit } }),
    staleTime: 15_000,
  });
  const rows = q.data?.data ?? [];
  const uid = useId();
  return (
    <div>
      <div className="mb-3 flex items-center justify-end gap-2">
        <label htmlFor={`${uid}-limit`} className="font-label text-xs font-bold tracking-[0.12em] text-b2b-muted uppercase">
          {t.historyView}
        </label>
        <Select id={`${uid}-limit`} value={String(limit)} onChange={(e) => setLimit(Number(e.target.value))} className="!min-h-9 !w-36 !py-1.5 text-sm">
          {[10, 25, 50, 100].map((n) => (
            <option key={n} value={n}>
              {t.historyRows(n)}
            </option>
          ))}
        </Select>
      </div>
      <QueryState q={q} empty={q.data && !rows.length ? <Empty title={t.historyEmpty} body={t.historyEmptyBody} /> : undefined}>
        <Table head={[...t.historyHead]}>
          {rows.map((h, i) => (
            <tr key={`${h.at}-${i}`}>
              <td className="whitespace-nowrap">{fmt.dateTime(h.at)}</td>
              <td className="whitespace-nowrap">{h.actor_name ?? '—'}</td>
              <td>
                <span className="font-semibold">{h.provider}</span>
                {h.changed.length > 0 && <span className="block font-mono text-xs font-normal break-words text-b2b-muted">{h.changed.join(', ')}</span>}
              </td>
              <td className="max-w-[20rem] break-words">{h.reason}</td>
            </tr>
          ))}
        </Table>
      </QueryState>
    </div>
  );
}

function IntegrationCard({ view, webhookUrl, waWebhookUrl, oauthRedirects }: { view: IntegrationView; webhookUrl: string; waWebhookUrl: string; oauthRedirects: Record<string, string> }) {
  const t = useDict('admin').integrations;
  const locale = useLocale((s) => s.locale);
  const qc = useQueryClient();
  const me = useAuth((s) => s.user);
  const defs = INTEGRATION_PROVIDERS[view.kind];
  const initialProvider = view.provider ?? (view.env.provider in defs ? view.env.provider : Object.keys(defs)[0]!);
  const [provider, setProvider] = useState(initialProvider);
  const [config, setConfig] = useState<Record<string, string>>(view.config);
  /** Rahasia: undefined = pertahankan, string = ganti, null = hapus. */
  const [secrets, setSecrets] = useState<Record<string, string | null | undefined>>({});
  const [editing, setEditing] = useState<Record<string, boolean>>({});
  const [reveal, setReveal] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<'' | 'save' | 'test' | 'reset'>('');
  const [testTo, setTestTo] = useState(me?.email ?? '');
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string; message_en?: string } | null>(null);
  const [storageTest, setStorageTest] = useState<StorageTest | null>(null);
  const [waTo, setWaTo] = useState('');
  const [waMode, setWaMode] = useState<'template' | 'text'>('template');
  const shown = (r: { message: string; message_en?: string }) => (locale === 'en' && r.message_en ? r.message_en : r.message);

  // Muat ulang form saat data server berubah (setelah simpan / reset).
  useEffect(() => {
    setProvider(view.provider ?? (view.env.provider in defs ? view.env.provider : Object.keys(defs)[0]!));
    setConfig(view.config);
    setSecrets({});
    setEditing({});
    setErrors({});
  }, [view.updated_at, view.source]); // eslint-disable-line react-hooks/exhaustive-deps

  const def = defs[provider]!;
  const sameProvider = view.source === 'dashboard' && view.provider === provider;
  const fieldValue = (f: IntegrationField) => config[f.key] ?? f.default ?? '';
  const dirty = useMemo(() => {
    if (view.source !== 'dashboard' || view.provider !== provider) return true;
    if (Object.values(secrets).some((v) => v !== undefined)) return true;
    return def.fields.some((f) => f.type !== 'secret' && (view.config[f.key] ?? f.default ?? '') !== (config[f.key] ?? f.default ?? ''));
  }, [view, provider, config, secrets, def]);
  const production = view.kind === 'payment' && provider === 'midtrans' && fieldValue({ key: 'MIDTRANS_MODE', default: 'sandbox' } as IntegrationField) === 'production';
  const Icon = ICON[view.kind];
  const [sub, setSub] = useTabParam<View>('view', VIEWS, 'settings');

  async function save() {
    setBusy('save');
    setErrors({});
    try {
      const cfg: Record<string, string> = {};
      for (const f of def.fields) if (f.type !== 'secret') cfg[f.key] = fieldValue(f);
      const sec: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(secrets)) if (v !== undefined) sec[k] = v;
      await api(`/v1/admin/platform/integrations/${view.kind}`, { method: 'PUT', body: { provider, config: cfg, secrets: sec, reason } });
      toast.success(view.kind === 'storage' ? t.storage.savedRestart : t.saved);
      setReason('');
      setStorageTest(null);
      setTestResult(null);
      qc.invalidateQueries({ queryKey: ['platform-integrations'] });
    } catch (e) {
      if (e instanceof ApiError && e.problem.errors) setErrors(Object.fromEntries(e.problem.errors.map((x) => [x.path, x.message])));
      toast.error(e);
    } finally {
      setBusy('');
    }
  }
  async function test(waSend = false) {
    setBusy('test');
    setTestResult(null);
    setStorageTest(null);
    try {
      if (view.kind === 'storage') {
        setStorageTest(await api<StorageTest>('/v1/admin/platform/integrations/storage/test', { method: 'POST', body: {} }));
        qc.invalidateQueries({ queryKey: ['platform-integrations'] });
        return;
      }
      const body = view.kind === 'email' ? { to: testTo || undefined } : view.kind === 'whatsapp' && waSend ? { to: waTo, mode: waMode } : {};
      const r = await api<{ ok: boolean; message: string; message_en?: string }>(`/v1/admin/platform/integrations/${view.kind}/test`, { body });
      setTestResult(r);
      qc.invalidateQueries({ queryKey: ['platform-integrations'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy('');
    }
  }
  async function resetToEnv() {
    if (!confirm(t.resetConfirm)) return;
    setBusy('reset');
    try {
      await api(`/v1/admin/platform/integrations/${view.kind}`, { method: 'DELETE', body: { reason: reason.trim().length >= 5 ? reason : t.resetReason } });
      toast.success(t.resetDone);
      qc.invalidateQueries({ queryKey: ['platform-integrations'] });
    } catch (e) {
      toast.error(e);
    } finally {
      setBusy('');
    }
  }

  return (
    <Card
      title={
        <span className="flex flex-wrap items-center gap-2">
          <Icon className="size-4" /> {t.kind[view.kind]}
          {view.source === 'dashboard' ? <Badge tone="green">{t.sourceDashboard}</Badge> : <Badge tone="neutral">{t.sourceEnv(view.env.provider)}</Badge>}
          {view.last_test && <Badge tone={view.last_test.ok ? 'green' : 'red'}>{view.last_test.ok ? t.lastTestOk : t.lastTestFail}</Badge>}
        </span>
      }
    >
      {view.source === 'env' && <p className="mb-4 text-sm text-b2b-muted">{t.envNote(view.env.provider)}</p>}
      {view.secrets_unreadable && (
        <p className="mb-4 flex items-start gap-2 border border-red-500/30 bg-red-500/5 p-3 text-sm text-red-700">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {t.unreadable}
        </p>
      )}

      <Tabs
        label={t.viewsAria(t.kind[view.kind])}
        value={sub}
        onChange={(id, o) => setSub(id as View, undefined, o)}
        tabs={[
          {
            id: 'settings',
            label: t.views.settings,
            keepMounted: true,
            render: () => (
              <div>
      {view.storage && <StorageStatus info={view.storage} />}
      {view.kind === 'storage' && view.storage && <StorageMigration info={view.storage} provider={provider} dirty={dirty} />}
      {/* Pilih provider */}
      <fieldset className={view.storage ? 'mt-5' : undefined}>
        <legend className="mb-2 text-xs font-bold tracking-[0.14em] text-b2b-muted uppercase">{t.provider}</legend>
        <div role="radiogroup" className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {Object.entries(defs).map(([id, d]) => {
            const on = id === provider;
            return (
              <button
                key={id}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => {
                  setProvider(id);
                  setErrors({});
                }}
                className={cx(
                  'flex flex-col items-start gap-1 border-2 p-3 text-left transition',
                  on ? 'border-b2b-ink bg-b2b-ink text-b2b-on-ink shadow-[inset_0_-3px_0_var(--color-rave-primary)]' : 'border-b2b-line hover:border-b2b-ink/40',
                )}
              >
                <span className="flex w-full items-center gap-2 text-sm font-bold">
                  {d.label}
                  {view.source === 'dashboard' && view.provider === id && <span className={cx('ml-auto text-xs font-bold tracking-wider uppercase', on ? 'text-rave-primary' : 'text-emerald-700')}>{view.storage && !(view.storage.pending_restart === false && view.storage.active.catalog?.driver === id) ? t.savedBadge : t.active}</span>}
                </span>
                <span className={cx('text-xs leading-snug', on ? 'text-b2b-on-ink/75' : 'text-b2b-muted')}>{d.description}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      {/* Field provider */}
      {def.fields.length > 0 && (
        <div className="mt-6 grid gap-4 md:grid-cols-2">
          {def.fields.map((f) => {
            const err = errors[f.key];
            if (f.type === 'secret') {
              const stored = sameProvider ? view.secrets[f.key] : null;
              const pending = secrets[f.key];
              const showInput = !stored || editing[f.key] || pending === null;
              return (
                <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={f.hint} error={err}>
                  {stored && !showInput ? (
                    <div className="flex items-center gap-2">
                      <span className="flex h-10 flex-1 items-center gap-2 border border-b2b-line bg-b2b-card px-3 font-mono text-sm">
                        <KeyRound className="size-4 text-b2b-muted" /> {stored}
                      </span>
                      <Button size="sm" variant="outline-ink" onClick={() => setEditing({ ...editing, [f.key]: true })}>
                        {t.replace}
                      </Button>
                      {!f.required && (
                        <Button size="sm" variant="ghost" onClick={() => setSecrets({ ...secrets, [f.key]: null })}>
                          {t.remove}
                        </Button>
                      )}
                    </div>
                  ) : (
                    <div className="relative">
                      <Input
                        type={reveal[f.key] ? 'text' : 'password'}
                        autoComplete="new-password"
                        spellCheck={false}
                        value={typeof pending === 'string' ? pending : ''}
                        onChange={(e) => setSecrets({ ...secrets, [f.key]: e.target.value })}
                        placeholder={pending === null ? t.willRemove : stored ? t.keepPlaceholder : (f.placeholder ?? '')}
                        className="pr-10 font-mono"
                      />
                      <button type="button" onClick={() => setReveal({ ...reveal, [f.key]: !reveal[f.key] })} className="absolute top-1/2 right-2 -translate-y-1/2 p-1 text-b2b-muted hover:text-b2b-ink" aria-label={t.toggleReveal}>
                        {reveal[f.key] ? <EyeOff className="size-4" /> : <Eye className="size-4" />}
                      </button>
                      {f.key === 'WA_VERIFY_TOKEN' && (
                        <Button
                          size="sm"
                          variant="ghost"
                          className="mt-2"
                          icon={<Wand2 className="size-3.5" />}
                          onClick={() => {
                            const b = crypto.getRandomValues(new Uint8Array(24));
                            setSecrets({ ...secrets, [f.key]: Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('') });
                            setReveal({ ...reveal, [f.key]: true });
                          }}
                        >
                          {t.waGenerate}
                        </Button>
                      )}
                    </div>
                  )}
                </Field>
              );
            }
            if (f.type === 'select')
              return (
                <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={f.hint} error={err}>
                  <Select value={fieldValue(f)} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })}>
                    {f.options!.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                </Field>
              );
            return (
              <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`} hint={f.hint} error={err}>
                <Input type={f.type === 'url' ? 'url' : 'text'} value={fieldValue(f)} placeholder={f.placeholder} onChange={(e) => setConfig({ ...config, [f.key]: e.target.value })} />
              </Field>
            );
          })}
        </div>
      )}
      {def.docs && (
        <a href={def.docs} target="_blank" rel="noreferrer" className="mt-3 inline-flex items-center gap-1 text-xs font-bold text-b2b-muted underline-offset-4 hover:text-b2b-ink hover:underline">
          {t.getKeys(def.label)} <ExternalLink className="size-3" />
        </a>
      )}

      {/* Payment: URL notifikasi + peringatan produksi */}
      {view.kind === 'payment' && provider === 'midtrans' && (
        <div className="mt-5 space-y-3">
          <div>
            <p className="mb-1.5 text-sm font-bold">{t.notificationUrl}</p>
            <div className="flex items-center gap-2">
              <code className="flex h-10 min-w-0 flex-1 items-center truncate border border-b2b-line bg-b2b-card px-3 text-xs">{webhookUrl}</code>
              <Button
                size="sm"
                variant="outline-ink"
                icon={<Copy className="size-3.5" />}
                onClick={() => navigator.clipboard.writeText(webhookUrl).then(() => toast.success(t.copied), () => toast.info(webhookUrl))}
              >
                {t.copy}
              </Button>
            </div>
            <p className="mt-1 text-xs text-b2b-muted">{t.notificationHint}</p>
          </div>
          {production && (
            <p className="flex items-start gap-2 border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {t.productionWarning}
            </p>
          )}
        </div>
      )}
      {/* WhatsApp (Meta): URL callback webhook + langkah pendaftaran */}
      {view.kind === 'whatsapp' && provider === 'meta' && waWebhookUrl && (
        <div className="mt-5 space-y-2">
          <p className="text-sm font-bold">{t.waWebhookTitle}</p>
          <div className="flex items-center gap-2">
            <code className="flex h-10 min-w-0 flex-1 items-center truncate border border-b2b-line bg-b2b-card px-3 text-xs">{waWebhookUrl}</code>
            <Button size="sm" variant="outline-ink" icon={<Copy className="size-3.5" />} onClick={() => navigator.clipboard.writeText(waWebhookUrl).then(() => toast.success(t.copied), () => toast.info(waWebhookUrl))}>
              {t.copy}
            </Button>
          </div>
          <p className="text-xs text-b2b-muted">{t.waWebhookHint}</p>
          {view.source === 'dashboard' && view.provider === 'meta' && <WaDeliveryStats />}
        </div>
      )}
      {/* Login sosial: Redirect URI yang didaftarkan di konsol tiap provider */}
      {view.kind === 'social' && provider === 'oauth' && (
        <div className="mt-5">
          <p className="mb-1.5 text-sm font-bold">{t.redirectUris}</p>
          <ul className="space-y-2">
            {Object.entries(oauthRedirects).map(([p, url]) => (
              <li key={p} className="flex items-center gap-2">
                <span className="w-20 shrink-0 text-xs font-bold capitalize text-b2b-muted">{p}</span>
                <code className="flex h-10 min-w-0 flex-1 items-center truncate border border-b2b-line bg-b2b-card px-3 text-xs">{url}</code>
                <Button size="sm" variant="outline-ink" icon={<Copy className="size-3.5" />} onClick={() => navigator.clipboard.writeText(url).then(() => toast.success(t.copied), () => toast.info(url))}>
                  {t.copy}
                </Button>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-b2b-muted">{t.redirectHint}</p>
        </div>
      )}
      {def.inert && <p className="mt-4 flex items-start gap-2 text-sm text-amber-700"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {view.kind === 'email' ? t.inertEmail : view.kind === 'whatsapp' ? t.inertWhatsapp : view.kind === 'social' ? t.inertSocial : view.kind === 'storage' ? t.inertStorage : t.inertPayment}</p>}

      {/* Simpan */}
      <div className="mt-6 grid gap-3 border-t border-b2b-line pt-5 md:grid-cols-[1fr_auto] md:items-end">
        <Field label={t.reason} hint={t.reasonHint}>
          <Textarea rows={2} value={reason} onChange={(e) => setReason(e.target.value)} placeholder={t.reasonPlaceholder} />
        </Field>
        <div className="flex flex-wrap gap-2 md:justify-end">
          {view.source === 'dashboard' && (
            <Button variant="ghost" icon={<RotateCcw className="size-4" />} loading={busy === 'reset'} onClick={resetToEnv}>
              {t.resetToEnv}
            </Button>
          )}
          <Button variant="ink" loading={busy === 'save'} disabled={!dirty || reason.trim().length < 5} onClick={save}>
            {production && view.config.MIDTRANS_MODE !== 'production' ? t.saveProduction : t.save}
          </Button>
        </div>
      </div>

      {view.updated_at && (
        <p className="mt-3 text-xs text-b2b-muted">{t.updated(fmt.dateTime(view.updated_at), view.updated_by ?? '—')}</p>
      )}
              </div>
            ),
          },
          {
            id: 'test',
            label: t.views.test,
            keepMounted: true,
            render: () => (
              <div>
      {/* Uji */}
      <div className="border border-dashed border-b2b-line p-4">
        <p className="flex items-center gap-2 text-sm font-bold">
          <PlugZap className="size-4" /> {view.kind === 'email' ? t.testEmailTitle : view.kind === 'whatsapp' ? t.testWaTitle : view.kind === 'social' ? t.testSocialTitle : view.kind === 'storage' ? t.storage.testTitle : t.testPaymentTitle}
        </p>
        {view.source !== 'dashboard' || dirty ? (
          <p className="mt-1 text-sm text-b2b-muted">{t.saveFirst}</p>
        ) : (
          <div className="mt-3 flex flex-wrap items-end gap-2">
            {view.kind === 'email' && (
              <div className="min-w-56 flex-1">
                <Input type="email" value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="nama@email.com" aria-label={t.testTo} />
              </div>
            )}
            {!(view.kind === 'whatsapp' && provider === 'webhook') && (
              <Button variant="outline-ink" icon={<Send className="size-4" />} loading={busy === 'test'} onClick={() => test()}>
                {view.kind === 'email' ? t.sendTest : view.kind === 'social' ? t.checkConfig : view.kind === 'storage' ? t.storage.testButton : t.testConnection}
              </Button>
            )}
          </div>
        )}
        {view.kind === 'whatsapp' && view.source === 'dashboard' && !dirty && !def.inert && (
          <div className="mt-4 border-t border-dashed border-b2b-line pt-4">
            <p className="text-sm font-bold">{t.waSendTitle}</p>
            <div className="mt-2 flex flex-wrap items-end gap-2">
              <div className="min-w-56 flex-1">
                <Input type="tel" inputMode="tel" value={waTo} onChange={(e) => setWaTo(e.target.value)} placeholder="08123456789 / +62…" aria-label={t.waTo} />
              </div>
              {provider === 'meta' && (
                <Select value={waMode} onChange={(e) => setWaMode(e.target.value as 'template' | 'text')} aria-label={t.waMode}>
                  <option value="template">{t.waModeTemplate}</option>
                  <option value="text">{t.waModeText}</option>
                </Select>
              )}
              <Button variant="outline-ink" icon={<Send className="size-4" />} loading={busy === 'test'} disabled={waTo.replace(/\D/g, '').length < 8} onClick={() => test(true)}>
                {t.sendTest}
              </Button>
            </div>
            <p className="mt-1 text-xs text-b2b-muted">{t.waSendHint}</p>
          </div>
        )}
        {view.kind === 'storage' && storageTest && <StorageTestResult r={storageTest} />}
        {view.kind !== 'storage' && (testResult ?? (view.last_test && !dirty ? view.last_test : null)) && (
          <p className={cx('mt-3 flex items-start gap-2 text-sm', (testResult ?? view.last_test)!.ok ? 'text-emerald-700' : 'text-red-600')}>
            {(testResult ?? view.last_test)!.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <XCircle className="mt-0.5 size-4 shrink-0" />}
            <span className="whitespace-pre-line">
              {shown((testResult ?? view.last_test)!)}
              {!testResult && view.last_test && <span className="ml-1 text-xs text-b2b-muted">· {fmt.dateTime(view.last_test.at)}</span>}
            </span>
          </p>
        )}
      </div>
              </div>
            ),
          },
          { id: 'history', label: t.views.history, render: () => <IntegrationHistory kind={view.kind} /> },
        ]}
      />
    </Card>
  );
}

/** Ringkasan status pengiriman WhatsApp 24 jam terakhir (dari webhook Meta). */
function WaDeliveryStats() {
  const t = useDict('admin').integrations;
  const q = useQuery({
    queryKey: ['platform-integrations', 'wa-delivery'],
    queryFn: () => api<{ last_24h: Record<string, number>; last_event_at: string | null; unavailable?: boolean }>('/v1/admin/platform/integrations/whatsapp/delivery'),
    refetchInterval: 60_000,
  });
  if (!q.data) return null;
  const d = q.data;
  return (
    <p className="text-xs text-b2b-muted">
      <span className="font-bold text-b2b-ink">{t.waStatsTitle}:</span>{' '}
      {d.unavailable ? t.waStatsUnavailable : d.last_event_at ? `${(['sent', 'delivered', 'read', 'failed'] as const).map((k) => `${t.waStatus[k]} ${d.last_24h[k] ?? 0}`).join(' · ')} · ${t.waLastEvent(fmt.dateTime(d.last_event_at))}` : t.waNoEvents}
    </p>
  );
}

export const pickMsg = (locale: string, r: { message: string; message_en?: string }) => (locale === 'en' && r.message_en ? r.message_en : r.message);

/** Ringkasan di tab Ringkasan: driver aktif per layanan. */
function StorageSummary({ info }: { info: StorageInfo }) {
  const t = useDict('admin').integrations.storage;
  return (
    <ul className="mt-3 space-y-1 border-t border-dashed border-b2b-line pt-3 text-sm">
      {info.services.map((s) => {
        const a = info.active[s];
        return (
          <li key={s} className="flex flex-wrap items-center justify-between gap-2">
            <span className="text-b2b-muted">{t.service(s)}</span>
            <span className="font-semibold">{a ? (a.driver === 's3' ? `${t.driverS3}${a.bucket ? ` · ${a.bucket}` : ''}` : t.driverLocal) : t.notRunning}</span>
          </li>
        );
      })}
      {info.pending_restart !== false && <li><Badge tone="amber">{info.pending_restart ? t.pendingTitle : t.notRunning}</Badge></li>}
    </ul>
  );
}

/** Panel status: driver aktif catalog & finance, status restart, peringatan fallback. */
export function StorageStatus({ info }: { info: StorageInfo }) {
  const t = useDict('admin').integrations.storage;
  return (
    <section aria-labelledby="storage-status" className="border border-b2b-line p-4">
      <h3 id="storage-status" className="text-sm font-bold">{t.statusTitle}</h3>
      <p className="mt-1 text-xs text-b2b-muted">{t.statusHint}</p>
      <ul className="mt-3 grid gap-3 md:grid-cols-2">
        {info.services.map((s) => {
          const a = info.active[s];
          return (
            <li key={s} className="min-w-0 border border-b2b-line bg-b2b-card p-3 text-sm">
              <p className="font-bold">{t.service(s)}</p>
              {!a ? (
                <p className="mt-1 text-amber-800">{t.notRunning}</p>
              ) : (
                <>
                  <p className="mt-1 flex flex-wrap items-center gap-2">
                    <Badge tone={a.driver === 's3' ? 'green' : 'neutral'}>{a.driver === 's3' ? t.driverS3 : t.driverLocal}</Badge>
                    <span className="text-xs text-b2b-muted">{a.source === 'dashboard' ? t.sourceDashboard : t.sourceEnv}</span>
                  </p>
                  {a.driver === 's3' && (
                    <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
                      {a.bucket && (<><dt className="text-b2b-muted">{t.bucket}</dt><dd className="font-mono break-all">{a.bucket}</dd></>)}
                      {a.endpoint_host && (<><dt className="text-b2b-muted">{t.endpoint}</dt><dd className="font-mono break-all">{a.endpoint_host}</dd></>)}
                      {a.region && (<><dt className="text-b2b-muted">{t.region}</dt><dd className="font-mono">{a.region}{a.path_style !== undefined && ` · ${t.pathStyle(a.path_style)}`}</dd></>)}
                    </dl>
                  )}
                  <p className="mt-2 text-xs text-b2b-muted">{t.startedAt(fmt.dateTime(a.started_at))}</p>
                  {a.fallback_reason && (
                    <p role="alert" className="mt-2 flex items-start gap-2 border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-800">
                      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
                      <span><strong>{t.fallbackTitle}.</strong> {t.fallback(a.fallback_reason)}</span>
                    </p>
                  )}
                </>
              )}
            </li>
          );
        })}
      </ul>
      {info.pending_restart === true && (
        <p role="status" className="mt-3 flex items-start gap-2 border border-amber-500/40 bg-amber-500/10 p-3 text-sm text-amber-800">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" />
          <span><strong>{t.pendingTitle}.</strong> {t.pendingBody}</span>
        </p>
      )}
      {info.pending_restart === null && <p className="mt-3 text-sm text-b2b-muted">{t.pendingUnknown}</p>}
      {info.pending_restart === false && <p className="mt-3 flex items-center gap-2 text-sm text-emerald-700"><CheckCircle2 className="size-4" /> {t.inSync}</p>}
    </section>
  );
}

/** Peringatan migrasi: prospektif sebelum simpan, daftar langkah server setelah simpan. */
export function StorageMigration({ info, provider, dirty }: { info: StorageInfo; provider: string; dirty: boolean }) {
  const t = useDict('admin').integrations.storage;
  const locale = useLocale((s) => s.locale);
  const prospective = dirty && provider !== info.configured_driver ? (provider === 's3' ? 'local_to_s3' : 's3_to_local') : dirty && provider === 's3' ? 's3_changed' : null;
  const transition = prospective ?? info.transition;
  if (!transition) return null;
  const manual = transition !== 's3_changed';
  return (
    <section aria-label={t.transitionTitle[transition]} className="mt-5 border-2 border-amber-500/50 bg-amber-500/10 p-4 text-sm text-amber-900">
      <p className="flex items-start gap-2 font-bold">
        <AlertTriangle className="mt-0.5 size-4 shrink-0" /> {t.transitionTitle[transition]}
      </p>
      {manual && <p className="mt-2 font-semibold">{t.manualWarn}</p>}
      {prospective ? (
        <p className="mt-2">{t.beforeSave}</p>
      ) : (
        info.checklist.length > 0 && (
          <>
            <p className="mt-2 font-bold">{t.checklistTitle}</p>
            <ol className="mt-1 list-decimal space-y-1 pl-5">
              {info.checklist.map((c) => (
                <li key={c.id}>{locale === 'en' && c.text_en ? c.text_en : c.text}</li>
              ))}
            </ol>
          </>
        )
      )}
    </section>
  );
}

/** Hasil uji bucket per langkah; langkah gagal disorot. */
export function StorageTestResult({ r }: { r: StorageTest }) {
  const t = useDict('admin').integrations.storage;
  const locale = useLocale((s) => s.locale);
  return (
    <div className="mt-3" role="status">
      <p className={cx('flex items-start gap-2 text-sm font-semibold', r.ok ? 'text-emerald-700' : 'text-red-600')}>
        {r.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0" /> : <XCircle className="mt-0.5 size-4 shrink-0" />}
        <span className="whitespace-pre-line">{r.steps.length === 0 && !r.ok ? t.testLocal : pickMsg(locale, r)}</span>
      </p>
      {r.steps.length > 0 && (
        <ol className="mt-2 divide-y divide-b2b-line border border-b2b-line text-sm">
          {r.steps.map((s) => (
            <li key={s.step} className={cx('flex flex-wrap items-start gap-x-3 gap-y-1 px-3 py-2', !s.ok && 'bg-red-500/10')}>
              {s.ok ? <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-emerald-700" aria-hidden /> : <XCircle className="mt-0.5 size-4 shrink-0 text-red-600" aria-hidden />}
              <span className="min-w-36 font-semibold">{t.stepLabels[s.step] ?? s.step}</span>
              <span className={cx('text-xs font-bold uppercase', s.ok ? 'text-emerald-700' : 'text-red-600')}>{s.ok ? t.stepOk : t.stepFail}</span>
              <span className="text-xs text-b2b-muted">{t.ms(s.ms)}</span>
              <span className="min-w-0 basis-full pl-7 break-words text-b2b-muted">{pickMsg(locale, s)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
