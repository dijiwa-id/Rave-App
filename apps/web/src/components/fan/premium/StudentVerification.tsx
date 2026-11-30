import { useId, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileCheck2, GraduationCap, Upload } from 'lucide-react';
import { api, fmt } from '@/lib/api';
import { localeTag, useDict } from '@/lib/i18n';
import { Button, confirmDialog, cx, Skeleton, toast } from '@/components/ui';
import { fileSize, institutionValid, PREMIUM_KEYS, STUDENT_DOC_ACCEPT, studentDocType, validateStudentDoc, type PremiumStudent } from '@/lib/premium';
import { usePremiumError } from './shared';

const STUDENT_KEY = [...PREMIUM_KEYS.all, 'student'] as const;

const readDataUrl = (f: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });

const TONE: Record<PremiumStudent['status'], string> = {
  NONE: 'border-white/25 text-rave-muted',
  PENDING: 'border-amber-400/60 text-amber-200',
  APPROVED: 'border-rave-primary/70 text-rave-primary-text',
  EXPIRED: 'border-white/25 text-rave-muted',
  REJECTED: 'border-red-400/60 text-red-300',
};

/**
 * Verifikasi pelajar (Pengaturan → Langganan): status (menunggu / disetujui sampai / ditolak + alasan), unggah bukti
 * (JPG/PNG/PDF ≤ 2 MB, divalidasi di klien sebelum dikirim sebagai base64), batalkan pengajuan.
 */
export function StudentVerification() {
  const dp = useDict('premium');
  const d = dp.student;
  const qc = useQueryClient();
  const errText = usePremiumError();
  const q = useQuery({ queryKey: STUDENT_KEY, queryFn: () => api<PremiumStudent>('/v1/premium/student'), staleTime: 30_000 });
  const [institution, setInstitution] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [fileErr, setFileErr] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  // `?student=1` (dari tombol "Verifikasi status pelajar" di /premium) → formulir langsung terbuka.
  const [params] = useSearchParams();
  const [formOpen, setFormOpen] = useState(params.get('student') === '1');
  const input = useRef<HTMLInputElement>(null);
  const ids = { inst: useId(), file: useId(), instErr: useId(), fileErr: useId() };
  const st = q.data;

  function pick(f: File | undefined) {
    if (!f) return;
    const e = validateStudentDoc(f);
    setFileErr(e === 'size' ? d.fileErrors.size(fileSize(f.size, localeTag())) : e ? d.fileErrors[e] : null);
    setFile(e ? null : f);
    if (input.current) input.current.value = '';
  }
  async function reload() {
    await Promise.all([qc.invalidateQueries({ queryKey: STUDENT_KEY }), qc.invalidateQueries({ queryKey: PREMIUM_KEYS.me }), qc.invalidateQueries({ queryKey: PREMIUM_KEYS.plans })]);
  }
  async function submit() {
    setTouched(true);
    if (!institutionValid(institution)) return;
    if (!file) return setFileErr(d.fileRequired);
    if (busy) return;
    setBusy(true);
    try {
      let data: string;
      try {
        data = await readDataUrl(file);
      } catch {
        setFileErr(d.readFailed);
        return;
      }
      await api('/v1/premium/student', { body: { institution: institution.trim(), document: { content_type: studentDocType(file), data_base64: data } } });
      toast.success(d.submitted);
      setFile(null);
      setInstitution('');
      setTouched(false);
      setFormOpen(false);
      await reload();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  }
  async function cancel() {
    const ok = await confirmDialog({ title: d.cancelTitle, body: d.cancelBody, confirmLabel: d.cancel, cancelLabel: d.keep, danger: true });
    if (!ok) return;
    setBusy(true);
    try {
      await api('/v1/premium/student', { method: 'DELETE' });
      toast.success(d.cancelled);
      await reload();
    } catch (e) {
      toast.error(errText(e));
    } finally {
      setBusy(false);
    }
  }

  const instErr = touched && !institutionValid(institution) ? d.institutionError : null;
  const canSubmit = !st || st.status === 'NONE' || st.status === 'REJECTED' || st.status === 'EXPIRED';
  const showForm = canSubmit && formOpen;

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 font-bold text-white">
          <GraduationCap className="size-4 text-rave-primary-text" aria-hidden /> {d.title}
        </h3>
        {st && <span className={cx('rave-label border px-1.5 py-0.5 !text-[10px]', TONE[st.status])}>{d.status[st.status]}</span>}
      </div>
      {q.isLoading ? (
        <Skeleton className="h-16 w-full" />
      ) : q.error && !st ? (
        <p role="alert" className="text-sm text-red-300">
          {errText(q.error)}{' '}
          <button type="button" className="min-h-11 font-bold underline" onClick={() => q.refetch()}>
            {dp.manage.retry}
          </button>
        </p>
      ) : (
        <>
          <p className="text-sm text-rave-muted" aria-live="polite">
            {st?.status === 'PENDING' && st.submitted_at
              ? d.pendingBody(fmt.date(st.submitted_at))
              : st?.status === 'APPROVED' && st.valid_until
                ? d.approvedBody(fmt.date(st.valid_until))
                : st?.status === 'EXPIRED'
                  ? d.expiredBody
                  : st?.status === 'REJECTED'
                    ? d.rejectedBody(st.rejection_reason ?? '—')
                    : d.intro(st?.verify_months ?? 12)}
          </p>
          {st?.status === 'PENDING' && (
            <Button variant="outline" size="sm" className="h-11" loading={busy} onClick={() => void cancel()}>
              {d.cancel}
            </Button>
          )}
          {canSubmit && !showForm && (
            <Button variant="outline" size="sm" className="h-11" onClick={() => setFormOpen(true)}>
              {st?.status === 'NONE' ? d.start : d.resubmit}
            </Button>
          )}
          {showForm && (
            <form
              className="grid gap-3 border border-white/10 bg-white/[0.02] p-4"
              noValidate
              onSubmit={(e) => {
                e.preventDefault();
                void submit();
              }}
            >
              <div>
                <label htmlFor={ids.inst} className="mb-1.5 block text-xs font-bold tracking-wide text-rave-muted uppercase">
                  {d.institution}
                </label>
                <input
                  id={ids.inst}
                  className="settings-input"
                  value={institution}
                  maxLength={120}
                  placeholder={d.institutionPlaceholder}
                  onChange={(e) => setInstitution(e.target.value)}
                  onBlur={() => institution && setTouched(true)}
                  aria-invalid={!!instErr || undefined}
                  aria-describedby={instErr ? ids.instErr : undefined}
                  autoComplete="organization"
                />
                {instErr && (
                  <p id={ids.instErr} className="mt-1 text-xs text-red-300">
                    {instErr}
                  </p>
                )}
              </div>
              <div>
                <label htmlFor={ids.file} className="mb-1.5 block text-xs font-bold tracking-wide text-rave-muted uppercase">
                  {d.file} <span className="font-normal normal-case">· {d.fileHint}</span>
                </label>
                <input id={ids.file} ref={input} type="file" accept={STUDENT_DOC_ACCEPT} className="sr-only" onChange={(e) => pick(e.target.files?.[0])} aria-describedby={fileErr ? ids.fileErr : undefined} aria-invalid={!!fileErr || undefined} />
                <div className="flex flex-wrap items-center gap-3">
                  <Button type="button" variant="outline" size="sm" className="h-11" icon={file ? <FileCheck2 className="size-4" /> : <Upload className="size-4" />} onClick={() => input.current?.click()}>
                    {file ? d.change : d.choose}
                  </Button>
                  {file && (
                    <span className="min-w-0 truncate text-sm text-white" title={file.name}>
                      {file.name} · {fileSize(file.size, localeTag())}
                    </span>
                  )}
                </div>
                {fileErr && (
                  <p id={ids.fileErr} role="alert" className="mt-1 text-xs text-red-300">
                    {fileErr}
                  </p>
                )}
              </div>
              <p className="text-xs text-rave-subtle">{d.privacy}</p>
              <div className="flex justify-end">
                <Button type="submit" variant="primary" className="h-11" loading={busy}>
                  {d.submit}
                </Button>
              </div>
            </form>
          )}
        </>
      )}
    </div>
  );
}
