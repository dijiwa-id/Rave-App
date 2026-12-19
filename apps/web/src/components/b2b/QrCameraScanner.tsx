import { useEffect, useRef, useState, type MutableRefObject } from 'react';

/**
 * Pemindai QR kamera untuk gate check-in (#26 tahap 2). Memakai BarcodeDetector bawaan (Chrome/Edge/Android) bila ada;
 * selain itu (Safari, Firefox) memuat jsQR secara dinamis — tidak ikut bundle awal. Payload yang sama diabaikan selama
 * `cooldownMs` agar satu tiket di depan kamera tidak terkirim berkali-kali.
 */
type Detector = (frame: HTMLVideoElement, canvas: HTMLCanvasElement) => Promise<string | null>;

async function makeDetector(): Promise<Detector> {
  const BD = (globalThis as any).BarcodeDetector;
  if (BD) {
    try {
      const formats: string[] = (await BD.getSupportedFormats?.()) ?? ['qr_code'];
      if (formats.includes('qr_code')) {
        const d = new BD({ formats: ['qr_code'] });
        return async (v) => ((await d.detect(v)) as { rawValue: string }[])[0]?.rawValue ?? null;
      }
    } catch {
      /* jatuh ke jsQR */
    }
  }
  const jsQR = (await import('jsqr')).default;
  return async (v, c) => {
    const w = v.videoWidth;
    const h = v.videoHeight;
    if (!w || !h) return null;
    // Perkecil frame (maks 640 px) — cukup untuk QR di jarak gate, jauh lebih ringan di ponsel.
    const scale = Math.min(1, 640 / Math.max(w, h));
    c.width = Math.round(w * scale);
    c.height = Math.round(h * scale);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(v, 0, 0, c.width, c.height);
    const img = ctx.getImageData(0, 0, c.width, c.height);
    return jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' })?.data ?? null;
  };
}

export function QrCameraScanner({
  onScan,
  labels,
  cooldownMs = 3000,
  lastRef,
}: {
  onScan: (payload: string) => void;
  labels: { denied: string; unavailable: string; hint: string };
  cooldownMs?: number;
  /** Cooldown scan terakhir milik pemanggil — bertahan saat pemindai dimatikan/dinyalakan ulang (mis. pindah tab). */
  lastRef?: MutableRefObject<{ payload: string; at: number }>;
}) {
  const video = useRef<HTMLVideoElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [error, setError] = useState<string | null>(null);
  const onScanRef = useRef(onScan);
  onScanRef.current = onScan;

  useEffect(() => {
    let stream: MediaStream | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let stopped = false;
    const last = lastRef?.current ?? { payload: '', at: 0 };
    (async () => {
      if (!navigator.mediaDevices?.getUserMedia) return setError(labels.unavailable);
      try {
        stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
      } catch (e: any) {
        return setError(e?.name === 'NotAllowedError' || e?.name === 'SecurityError' ? labels.denied : labels.unavailable);
      }
      if (stopped || !video.current) return stream.getTracks().forEach((t) => t.stop());
      video.current.srcObject = stream;
      await video.current.play().catch(() => {});
      const detect = await makeDetector();
      const tick = async () => {
        if (stopped || !video.current || !canvas.current) return;
        try {
          const p = await detect(video.current, canvas.current);
          const now = Date.now();
          if (p && (p !== last.payload || now - last.at > cooldownMs)) {
            last.payload = p;
            last.at = now;
            onScanRef.current(p);
          }
        } catch {
          /* frame belum siap */
        }
        timer = setTimeout(tick, 200);
      };
      void tick();
    })();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      stream?.getTracks().forEach((t) => t.stop());
    };
  }, [cooldownMs, labels.denied, labels.unavailable]);

  if (error) return <p className="rounded-none border border-red-300 bg-red-50 p-3 text-sm text-red-700">{error}</p>;
  return (
    <div>
      <div className="relative mx-auto aspect-square w-full max-w-sm overflow-hidden border-2 border-b2b-ink bg-black">
        <video ref={video} muted playsInline className="size-full object-cover" />
        <div className="pointer-events-none absolute inset-[15%] border-4 border-white/80" aria-hidden />
      </div>
      <canvas ref={canvas} className="hidden" aria-hidden />
      <p className="mt-2 text-center text-xs text-b2b-muted">{labels.hint}</p>
    </div>
  );
}
