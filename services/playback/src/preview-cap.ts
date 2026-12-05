// Pratinjau anonim (REQ-WEB-04, issue #8): batas durasi harus ditegakkan DI SERVER, bukan hanya di pemutar.
// Stream sesi preview_only tidak lagi di-302 ke berkas penuh; server meneruskan hanya N byte pertama (≈ preview_seconds).
// Rendisi gratis AAC di-mux `+faststart` (moov di depan), jadi potongan byte awal tetap bisa diputar sampai batas.

/** Margin di atas porsi proporsional (header MP4/moov + variasi bitrate), agar 30 dtk pertama tidak terpotong. */
const MARGIN = 1.1;
const HEADER_SLACK = 64 * 1024;
/** Tanpa durasi diketahui: asumsikan ≤ 192 kbps (batas AAC gratis tertinggi 160 kbps + margin). */
const FALLBACK_BYTES_PER_SEC = 24_000;

/** Jumlah byte maksimum yang boleh diterima pendengar anonim dari berkas sepanjang `total` byte. */
export function previewByteCap(total: number, durationMs: number, previewMs: number): number {
  if (!(total > 0)) return 0;
  const bySecs = (previewMs / 1000) * FALLBACK_BYTES_PER_SEC;
  const prop = durationMs > 0 ? Math.ceil(total * Math.min(1, previewMs / durationMs)) : Number.POSITIVE_INFINITY;
  const cap = Math.ceil(Math.min(prop, bySecs * 4) * MARGIN) + HEADER_SLACK;
  return Math.min(total, cap);
}

export type RangeResult = { start: number; end: number; partial: boolean } | 'unsatisfiable';

/** Jepit header Range klien ke [0, cap). Tanpa Range → seluruh potongan. */
export function clampRange(header: string | undefined, cap: number): RangeResult {
  if (!header) return { start: 0, end: cap - 1, partial: false };
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m || (m[1] === '' && m[2] === '')) return { start: 0, end: cap - 1, partial: false };
  let start: number;
  let end: number;
  if (m[1] === '') {
    const n = Number(m[2]); // sufiks: n byte terakhir (dari potongan)
    start = Math.max(0, cap - n);
    end = cap - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? cap - 1 : Math.min(Number(m[2]), cap - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end) || start >= cap || start > end) return 'unsatisfiable';
  return { start, end, partial: true };
}
