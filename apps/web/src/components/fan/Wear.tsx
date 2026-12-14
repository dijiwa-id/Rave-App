import { useId } from 'react';
import cracksUrl from '@/assets/grunge/cracks.svg';
import scratchUrl from '@/assets/grunge/scratch-fine.svg';
import grainUrl from '@/assets/grunge/grain-fine.svg';

/**
 * Lapisan aus tipis untuk ilustrasi SVG kaset/deck: butir mikro, debu di tepi, baret halus, retak rambut samar, dan
 * tepi yang sedikit terkikis. Diletakkan di dalam <svg> induk di atas permukaan yang dituakan, terpotong ke bentuk [x,y,w,h,rx].
 * Tekstur retak & gores = assets/grunge (sama dengan panel pemutar), noda = feTurbulence (tanpa berkas).
 * `seed` menggeser pola agar tiap aset tidak tampak identik; `strength` 0–1 mengatur kepekatan.
 */
export function Wear({
  x,
  y,
  w,
  h,
  rx = 0,
  seed = 1,
  strength = 1,
  edge = '#d9d2c4',
}: {
  x: number;
  y: number;
  w: number;
  h: number;
  rx?: number;
  seed?: number;
  strength?: number;
  /** Warna cat/plastik yang tampak saat tepi terkikis. */
  edge?: string;
}) {
  const u = useId().replace(/:/g, '');
  const id = (n: string) => `${u}-wear-${n}`;
  // Pergeseran tekstur deterministik per seed.
  const cx = -((seed * 137) % 300);
  const cy = -((seed * 89) % 320);
  const tile = (size: number) => {
    const out: [number, number][] = [];
    for (let ty = y + (cy % size); ty < y + h; ty += size) for (let tx = x + (cx % size); tx < x + w; tx += size) out.push([tx, ty]);
    return out;
  };
  return (
    <g pointerEvents="none" aria-hidden>
      <defs>
        <clipPath id={id('clip')}>
          <rect x={x} y={y} width={w} height={h} rx={rx} />
        </clipPath>
        {/* Debu & minyak tangan mengendap di tepi/sudut (oklusi) */}
        <filter id={id('soot')} x="-10%" y="-10%" width="120%" height="120%">
          <feGaussianBlur stdDeviation="5" result="b" />
          <feTurbulence type="fractalNoise" baseFrequency="0.08" numOctaves="3" seed={seed + 7} result="n" />
          <feComposite in="b" in2="n" operator="arithmetic" k1="1.6" k2="0.35" k3="0" k4="0" />
        </filter>
        <filter id={id('chip')} x="-5%" y="-5%" width="110%" height="110%">
          <feTurbulence type="fractalNoise" baseFrequency="0.3" numOctaves="2" seed={seed + 3} result="t" />
          <feDisplacementMap in="SourceGraphic" in2="t" scale="3.5" />
        </filter>
      </defs>
      <g clipPath={`url(#${id('clip')})`}>
        {/* Kusam tipis: butir mikro + debu mengendap di tepi/sudut */}
        {tile(160).map(([tx, ty]) => (
          <image key={`g${tx}-${ty}`} href={grainUrl} x={tx} y={ty} width="160" height="160" opacity={strength} />
        ))}
        <rect x={x} y={y} width={w} height={h} rx={rx} fill="none" stroke="#0d0a07" strokeOpacity={0.3 * strength} strokeWidth="8" filter={`url(#${id('soot')})`} />
        {/* Baret halus */}
        {tile(180).map(([tx, ty]) => (
          <image key={`s${tx}-${ty}`} href={scratchUrl} x={tx} y={ty} width="180" height="180" opacity={strength} />
        ))}
        {/* Retak rambut samar */}
        <image href={cracksUrl} x={x + cx * 0.6} y={y + cy * 0.6} width="600" height="600" opacity={0.55 * strength} />
      </g>
      {/* Tepi terkikis: cat/plastik terang yang tergosok di beberapa bagian bingkai */}
      <rect
        x={x + 1}
        y={y + 1}
        width={w - 2}
        height={h - 2}
        rx={Math.max(0, rx - 1)}
        fill="none"
        stroke={edge}
        strokeOpacity={0.18 * strength}
        strokeWidth="2"
        strokeDasharray="16 11 4 27 9 18 2 31"
        strokeDashoffset={seed * 17}
        filter={`url(#${id('chip')})`}
      />
    </g>
  );
}
