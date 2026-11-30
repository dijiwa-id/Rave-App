/**
 * Ukuran judul poster (nama artis di header band) menyesuaikan panjang teks: nama pendek tetap raksasa,
 * nama panjang turun bertahap agar seluruh baris muat di header — tidak ada baris pertama yang terpotong
 * di balik top bar. Kata tunggal yang sangat panjang juga memperkecil ukuran (tidak bisa dipatah rapi).
 */
export interface HeadlineFit {
  /** Nilai CSS `font-size` (clamp responsif). */
  fontSize: string;
  /** Batas baris (line-clamp). */
  maxLines: number;
  /** True bila teks mungkin terpotong oleh line-clamp → tampilkan `title` berisi nama lengkap. */
  clamped: boolean;
}

const TIERS: { max: number; size: string; lines: number }[] = [
  { max: 14, size: 'clamp(52px,9vw,140px)', lines: 2 },
  { max: 24, size: 'clamp(44px,7vw,112px)', lines: 3 },
  { max: 40, size: 'clamp(36px,5.2vw,84px)', lines: 3 },
  { max: 70, size: 'clamp(30px,4vw,64px)', lines: 4 },
  { max: Infinity, size: 'clamp(26px,3.2vw,52px)', lines: 4 },
];

export function headlineFit(text: string): HeadlineFit {
  const t = text.trim();
  const len = [...t].length;
  const longestWord = Math.max(0, ...t.split(/\s+/).map((w) => [...w].length));
  // Kata tunggal ≥ 12 karakter dihitung lebih berat (tidak bisa dipatah di spasi).
  const weight = Math.max(len, longestWord >= 12 ? 14 + (longestWord - 12) * 2.5 : 0);
  const tier = TIERS.find((x) => weight <= x.max) ?? TIERS[TIERS.length - 1]!;
  return { fontSize: tier.size, maxLines: tier.lines, clamped: len > 40 };
}
