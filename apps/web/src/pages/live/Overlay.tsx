import { useEffect, useRef, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import { api, fmt } from '@/lib/api';
import type { LiveTip } from '@/lib/types';
import { useDict } from '@/lib/i18n';

// /live/overlay/:id?token=… — Browser Source OBS (#51): latar transparan, alert saweran satu per satu (pita kuning RAVE).
// Polling 2 dtk; alert lama tidak diputar ulang saat dimuat (server hanya mengembalikan penanda di panggilan pertama).
// `?tts=1` → dibacakan lewat speechSynthesis browser (opsional).

interface OverlayPage {
  data: LiveTip[];
  last_id: number;
  alert_seconds: number;
}

export default function LiveOverlay() {
  const { id = '' } = useParams();
  const [sp] = useSearchParams();
  const token = sp.get('token') ?? '';
  const tts = sp.get('tts') === '1';
  const t = useDict('live').saweria;
  const [current, setCurrent] = useState<LiveTip | null>(null);
  const queue = useRef<LiveTip[]>([]);
  const lastId = useRef(0);
  const alertSec = useRef(15);
  const busy = useRef(false);

  // Latar transparan untuk OBS (CSS global memberi warna pada html/body).
  useEffect(() => {
    const prev = [document.documentElement.style.background, document.body.style.background];
    document.documentElement.style.background = 'transparent';
    document.body.style.background = 'transparent';
    return () => {
      document.documentElement.style.background = prev[0];
      document.body.style.background = prev[1];
    };
  }, []);

  useEffect(() => {
    let stop = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = () => {
      if (busy.current || stop) return;
      const tip = queue.current.shift();
      if (!tip) return;
      busy.current = true;
      setCurrent(tip);
      if (tts && 'speechSynthesis' in window) {
        const u = new SpeechSynthesisUtterance(`${tip.donor_name} menyawer ${tip.amount_idr} rupiah. ${tip.message}`);
        u.lang = 'id-ID';
        window.speechSynthesis.speak(u);
      }
      const ms = alertSec.current * (tip.amount_idr >= 100_000 ? 2 : 1) * 1000;
      setTimeout(() => {
        setCurrent(null);
        setTimeout(() => {
          busy.current = false;
          next();
        }, 600);
      }, ms);
    };
    const tick = async () => {
      try {
        const r = await api<OverlayPage>(`/v1/live/overlay/${id}/alerts`, { query: { token, after: lastId.current || undefined } });
        lastId.current = Math.max(lastId.current, r.last_id);
        alertSec.current = r.alert_seconds || 15;
        if (r.data.length) {
          queue.current.push(...r.data);
          next();
        }
      } catch {
        /* overlay diam bila gagal; coba lagi di putaran berikut */
      }
      if (!stop) timer = setTimeout(tick, 2000);
    };
    void tick();
    return () => {
      stop = true;
      clearTimeout(timer);
      window.speechSynthesis?.cancel();
    };
  }, [id, token, tts]);

  if (!current) return null;
  return (
    <div className="pointer-events-none fixed inset-x-0 bottom-10 flex justify-center px-6" role="status">
      <div className="max-w-[90vw] -rotate-1 border-4 border-rave-ink bg-rave-primary px-8 py-4 text-rave-ink shadow-[8px_8px_0_#181818]">
        <p className="font-label text-xs font-bold tracking-[0.18em] uppercase">{t.overlayBrand}</p>
        <p className="font-display text-5xl leading-[0.95] uppercase">
          {current.donor_name} · {fmt.idr(current.amount_idr)}
        </p>
        {current.message && <p className="mt-1 text-xl font-bold break-words">{current.message}</p>}
      </div>
    </div>
  );
}
