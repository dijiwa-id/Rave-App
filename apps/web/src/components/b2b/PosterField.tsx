import { useEffect, useId, useRef, useState } from 'react';
import { ImagePlus, Trash2 } from 'lucide-react';
import { Button, InfoTip, Input, toast } from '@/components/ui';
import { useDict } from '@/lib/i18n';
import { IMAGE_ACCEPT, uploadWithProgress } from '@/lib/upload';
import { posterDimsCheck, posterFileIssue } from '@/lib/eventForm';
import { Img } from '@/components/ui/Img';

/** Baca dimensi gambar lokal (objek URL) — null bila tidak terbaca. */
function readDims(src: string): Promise<{ w: number; h: number } | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ w: img.naturalWidth, h: img.naturalHeight });
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/**
 * Poster event: unggah dari perangkat (purpose 'event', milik org promotor aktif) atau tempel URL https.
 * Validasi klien: JPG/PNG ≤ 8 MB, ≥ 600 px; rasio ≠ 1:1 hanya peringatan. Nilai = `poster_url`.
 */
export function PosterField({ value, onChange, orgId, error, onBusyChange }: { value: string; onChange: (url: string) => void; orgId: string; error?: string; onBusyChange?: (busy: boolean) => void }) {
  const t = useDict('b2b').promotor.eventForm.poster;
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const abort = useRef<AbortController | null>(null);
  const [local, setLocal] = useState<{ preview: string; loaded: number; total: number; verifying: boolean } | null>(null);
  const [warn, setWarn] = useState<string | null>(null);
  const [fileErr, setFileErr] = useState<string | null>(null);

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    onBusyChange?.(!!local);
  }, [local, onBusyChange]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => void (local && URL.revokeObjectURL(local.preview)), [local?.preview]); // eslint-disable-line react-hooks/exhaustive-deps

  async function pick(file: File | undefined) {
    if (!file) return;
    setWarn(null);
    setFileErr(null);
    const issue = posterFileIssue(file);
    if (issue) return setFileErr(issue === 'type' ? t.typeErr : issue === 'size' ? t.sizeErr : t.emptyErr);
    const preview = URL.createObjectURL(file);
    const dims = await readDims(preview);
    if (!dims) {
      URL.revokeObjectURL(preview);
      return setFileErr(t.unreadable);
    }
    const c = posterDimsCheck(dims.w, dims.h);
    if (c.tooSmall) {
      URL.revokeObjectURL(preview);
      return setFileErr(t.tooSmall(dims.w, dims.h));
    }
    if (c.notSquare) setWarn(t.notSquare(dims.w, dims.h));
    abort.current?.abort();
    const ctrl = (abort.current = new AbortController());
    setLocal({ preview, loaded: 0, total: file.size, verifying: false });
    try {
      const r = await uploadWithProgress(file, 'artwork', {
        purpose: 'event',
        orgId,
        signal: ctrl.signal,
        onProgress: (p) => setLocal((s) => s && { ...s, loaded: p.loaded, total: p.total }),
        onSent: () => setLocal((s) => s && { ...s, verifying: true }),
      });
      for (const w of r.warnings) toast.info(w);
      onChange(r.url);
    } catch (e) {
      if ((e as Error).name !== 'AbortError') setFileErr((e as Error).message);
      setWarn(null);
    } finally {
      setLocal(null);
      if (input.current) input.current.value = '';
    }
  }

  const shown = local?.preview ?? value;
  const pct = local && local.total ? Math.min(100, Math.round((local.loaded / local.total) * 100)) : 0;
  const msgId = `${id}-msg`;
  const msg = fileErr ?? error;
  return (
    <div>
      <div className="flex flex-col gap-4 sm:flex-row">
        <div className="relative aspect-square w-full max-w-48 shrink-0 overflow-hidden border-2 border-dashed border-b2b-line bg-b2b-bg">
          {shown ? <Img src={shown} alt={t.previewAlt} width={192} height={192} className="size-full object-cover" /> : <div className="grid size-full place-items-center text-b2b-muted"><ImagePlus className="size-8" aria-hidden /></div>}
          {local && (
            <div className="absolute inset-x-0 bottom-0 bg-b2b-ink/80 p-2 text-xs font-bold text-white" role="status">
              {local.verifying ? t.verifying : `${t.uploading} ${pct}%`}
              <div className="mt-1 h-1 bg-white/30">
                <div className="h-full bg-rave-mustard" style={{ width: `${local.verifying ? 100 : pct}%` }} />
              </div>
            </div>
          )}
        </div>
        <div className="min-w-0 flex-1 space-y-3">
          <InfoTip label={value ? t.change : t.pick} descId={`${id}-hint`}>
            {t.hint}
          </InfoTip>
          <div className="flex flex-wrap gap-2">
            <input ref={input} type="file" accept={IMAGE_ACCEPT} className="sr-only" tabIndex={-1} aria-hidden onChange={(e) => pick(e.target.files?.[0])} />
            <Button type="button" variant="outline-ink" className="min-h-11" icon={<ImagePlus />} disabled={!!local} onClick={() => input.current?.click()} aria-describedby={`${id}-hint`}>
              {value ? t.change : t.pick}
            </Button>
            {value && !local && (
              <Button type="button" variant="outline-ink" className="min-h-11" icon={<Trash2 />} onClick={() => { onChange(''); setWarn(null); setFileErr(null); }}>
                {t.remove}
              </Button>
            )}
          </div>
          <label className="block">
            <span className="mb-1.5 block text-sm font-bold">
              {t.urlLabel}
              <span className="ml-2 font-normal text-b2b-muted">{t.urlHint}</span>
            </span>
            <Input type="url" inputMode="url" value={value} disabled={!!local} onChange={(e) => { onChange(e.target.value); setWarn(null); setFileErr(null); }} placeholder="https://…" aria-invalid={!!msg || undefined} aria-describedby={msg || warn ? msgId : undefined} />
          </label>
          {(msg || warn) && (
            <p id={msgId} role={msg ? 'alert' : undefined} className={msg ? 'text-xs font-semibold text-red-700' : 'text-xs font-semibold text-amber-700'}>
              {msg ?? warn}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
