import { useEffect, useId, useMemo, useState, type ComponentType } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { AlertTriangle, CheckCircle2, Copy, CreditCard, Eye, EyeOff, ExternalLink, KeyRound, LayoutGrid, LogIn, Mail, MessageCircle, PlugZap, Wand2, RotateCcw, Send, XCircle } from 'lucide-react';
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

interface IntegrationView {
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
}
interface IntegrationsResponse {
  data: IntegrationView[];
  history: { kind: string; provider: string; changed: string[]; reason: string; actor_name: string | null; at: string }[];
  webhook_url: string;
  whatsapp_webhook_url?: string;
  oauth_redirects?: Record<string, string>;
}

const ICON: Record<IntegrationKind, ComponentType<{ className?: string }>> = { email: Mail, whatsapp: MessageCircle, payment: CreditCard, social: LogIn };

const KINDS = ['email', 'whatsapp', 'payment', 'social'] as const satisfies readonly IntegrationKind[];
const TOP_TABS = ['overview', ...KINDS] as const;
type TopTab = (typeof TOP_TABS)[number];
const VIEWS = ['settings', 'test', 'history'] as const;
type View = (typeof VIEWS)[number];
type HistoryRow = IntegrationsResponse['history'][number];

export function PlatformIntegrations() {
  const t = useDict('admin').integrations;
  const q = useQuery({ queryKey: ['platform-integrations'], queryFn: () => api<IntegrationsResponse>('/v1/admin/platform/integrations') });
  const [tab, setTab] = useTabParam<TopTab>('tab', TOP_TABS, 'overview');
  const data = q.data;
  const tabs: TabDef[] = [
    { id: 'overview', label: t.tabs.overview, render: () => data && <Overview data={data} /> },
    ...KINDS.map<TabDef>((kind) => ({
      id: kind,
      label: t.tabs[kind],
      keepMounted: true, // draf form tidak hilang saat pindah tab
      render: () => {
        const v = data?.data.find((x) => x.kind === kind);
        return v && data ? <IntegrationCard view={v} webhookUrl={data.webhook_url} waWebhookUrl={data.whatsapp_webhook_url ?? ''} oauthRedirects={data.oauth_redirects ?? {}} /> : null;
      },
    })),
  ];
  return (
    <div>
      <PageHeader title={t.title} subtitle={t.subtitle} />
      <QueryState q={q}>{data && <Tabs label={t.tabsAria} value={tab} onChange={(id, o) => setTab(id as TopTab, { view: null }, o)} tabs={tabs} />}</QueryState>
    </div>
  );
}

/** Ringkasan: kartu status singkat tiap integrasi (provider, sumber konfigurasi, hasil uji terakhir) + tautan ke tabnya. */
function Overview({ data }: { data: IntegrationsResponse }) {
  const t = useDict('admin').integrations;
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
                      {def?.inert && <Badge tone="amber">{t.overviewInert}</Badge>}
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
                {v.secrets_unreadable && <p className="mt-3 text-sm text-red-700">{t.unreadable}</p>}
                <Link to={`?tab=${v.kind}`} className="mt-4 inline-flex min-h-11 items-center gap-1 text-sm font-bold text-b2b-ink underline-offset-4 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-b2b-ink">
                  {t.overviewOpen(t.tabs[v.kind])} <span aria-hidden>→</span>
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
function IntegrationHistory({ kind }: { kind: IntegrationKind }) {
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
      toast.success(t.saved);
      setReason('');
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
    try {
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
      {/* Pilih provider */}
      <fieldset>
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
                  {view.source === 'dashboard' && view.provider === id && <span className={cx('ml-auto text-xs font-bold tracking-wider uppercase', on ? 'text-rave-primary' : 'text-emerald-700')}>{t.active}</span>}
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
      {def.inert && <p className="mt-4 flex items-start gap-2 text-sm text-amber-700"><AlertTriangle className="mt-0.5 size-4 shrink-0" /> {view.kind === 'email' ? t.inertEmail : view.kind === 'whatsapp' ? t.inertWhatsapp : view.kind === 'social' ? t.inertSocial : t.inertPayment}</p>}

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
          <PlugZap className="size-4" /> {view.kind === 'email' ? t.testEmailTitle : view.kind === 'whatsapp' ? t.testWaTitle : view.kind === 'social' ? t.testSocialTitle : t.testPaymentTitle}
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
                {view.kind === 'email' ? t.sendTest : view.kind === 'social' ? t.checkConfig : t.testConnection}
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
        {(testResult ?? (view.last_test && !dirty ? view.last_test : null)) && (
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
