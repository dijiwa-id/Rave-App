import type { ImgHTMLAttributes } from 'react';
import { sized } from '@/lib/media';

type ImgProps = Omit<ImgHTMLAttributes<HTMLImageElement>, 'width' | 'height' | 'src' | 'alt' | 'loading' | 'fetchPriority'> & {
  src: string | null | undefined;
  /** Teks alternatif. Gambar dekoratif: `""` (otomatis aria-hidden tidak diperlukan). */
  alt: string;
  /** Ukuran intrinsik (px) — WAJIB: browser memesan ruang sebelum gambar tiba (cegah CLS). Ukuran tampil tetap diatur class. */
  width: number;
  height: number;
  /** Lebar tampil (px CSS) untuk varian `?w=` gambar unggahan katalog (`sized`); tanpa ini URL dipakai apa adanya. */
  variant?: number;
  /** Gambar LCP / di atas lipatan: eager + prioritas tinggi. Default: lazy + prioritas otomatis. */
  priority?: boolean;
};

/**
 * Gambar seragam RAVE: `loading="lazy"` + `decoding="async"` secara default, `width`/`height` wajib agar tidak ada
 * layout shift, varian WebP `?w=` bila `variant` diberikan, dan `priority` untuk gambar LCP (eager + fetchpriority high).
 * `src` kosong → tidak merender apa pun (pemanggil menaruh placeholder sendiri).
 */
export function Img({ src, alt, width, height, variant, priority = false, ...rest }: ImgProps) {
  if (!src) return null;
  return (
    <img
      {...rest}
      src={variant ? sized(src, variant) : src}
      alt={alt}
      width={width}
      height={height}
      loading={priority ? 'eager' : 'lazy'}
      decoding="async"
      fetchPriority={priority ? 'high' : undefined}
    />
  );
}
