/** Kode enum → label manusiawi; kode tak dikenal ditampilkan sebagai teks biasa (IN_REVIEW → "In review"), bukan mentah. */
export const label = (map: Record<string, string>, code: string | null | undefined) =>
  code ? (map[code] ?? code.charAt(0) + code.slice(1).toLowerCase().replace(/_/g, ' ')) : '';
