import { useEffect, useRef, useState } from 'react';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { HEAT_FULL_ZOOM, HEAT_GRADIENTS, INDONESIA_BOUNDS, MAX_ZOOM, MIN_ZOOM, OSM_ATTRIBUTION, OSM_TILES, PAN_BOUNDS, heatRadius, toHeatData, type HeatPoint } from '@/lib/insights';

/**
 * Peta OpenStreetMap + heat tingkat KOTA untuk dasbor Super Admin (#120). Dimuat lazy HANYA di tab Demografi
 * (leaflet + leaflet.heat + CSS = satu chunk). Aturan render:
 * - Leaflet menyentuh DOM, jadi semuanya di useEffect dengan cleanup `map.remove()` (aman StrictMode: mount ganda dibatalkan
 *   lewat flag `cancelled` sebelum peta dibuat).
 * - Lapisan heat baru dipasang setelah kontainer berukuran > 0 (leaflet.heat melempar IndexSizeError pada kanvas 0 px);
 *   ResizeObserver memanggil invalidateSize bila kontainer berubah/baru terlihat.
 * - Label titik dipasang sebagai ELEMEN teks (textContent), bukan string HTML → tidak ada injeksi markup dari data.
 */
export interface MapLayer {
  id: 'users' | 'events';
  points: HeatPoint[];
  gradient: Record<number, string>;
  /** Satuan di tooltip ("pengguna"/"tiket"). */
  unit: string;
  visible: boolean;
}
export const MAP_GRADIENTS = HEAT_GRADIENTS;

export default function InsightsMap({
  layers,
  label,
  formatNumber,
  tip,
  onTilesFailed,
  onFailed,
}: {
  layers: MapLayer[];
  label: string;
  formatNumber: (n: number) => string;
  tip: (label: string, n: string, unit: string) => string;
  /** true = tidak satu pun tile berhasil dimuat (jaringan/OSM tidak terjangkau). */
  onTilesFailed: (failed: boolean) => void;
  onFailed: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [map, setMap] = useState<L.Map | null>(null);
  // Callback terbaru tanpa memicu ulang efek pembuat peta.
  const cb = useRef({ onTilesFailed, onFailed });
  cb.current = { onTilesFailed, onFailed };

  useEffect(() => {
    let cancelled = false;
    let created: L.Map | null = null;
    let ro: ResizeObserver | null = null;
    (async () => {
      try {
        // leaflet.heat adalah skrip klasik yang membaca `L` global → pasang dulu, baru impor plugin.
        (globalThis as unknown as { L: typeof L }).L = L;
        await import('leaflet.heat');
        const el = host.current;
        if (cancelled || !el) return;
        const calm = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
        const m = L.map(el, {
          minZoom: MIN_ZOOM,
          maxZoom: MAX_ZOOM,
          maxBounds: PAN_BOUNDS,
          maxBoundsViscosity: 0.7,
          // Zoom bulat: zoom pecahan membuat garis putih (seam) antar-tile di Chromium.
          zoomSnap: 1,
          zoomControl: true,
          // Ponsel: satu jari menggulir halaman, dua jari menggeser/zoom peta (tidak "menjebak" gulir).
          dragging: !L.Browser.mobile,
          scrollWheelZoom: false,
          zoomAnimation: !calm,
          fadeAnimation: !calm,
          markerZoomAnimation: !calm,
        });
        created = m;
        m.setView([-2.5, 118], 4);
        let ok = false;
        let errors = 0;
        const tiles = L.tileLayer(OSM_TILES, { maxZoom: MAX_ZOOM, attribution: OSM_ATTRIBUTION, keepBuffer: 1 });
        tiles.on('tileload', (e: L.TileEvent) => {
          // Pengaman ganda: tile yang ditukar placeholder global dihitung gagal, bukan sukses.
          if ((e.tile as HTMLImageElement).dataset?.raveFallback) errors += 1;
          else ok = true;
        });
        tiles.on('tileerror', () => (errors += 1));
        tiles.on('load', () => cb.current.onTilesFailed(!ok && errors > 0));
        tiles.addTo(m);

        // Zoom aktif terbaca di DOM (uji visual/QA tanpa akses objek peta).
        const mark = () => (el.dataset.zoom = String(m.getZoom()));
        m.on('zoomend', mark);
        let fitted = false;
        let announced = false;
        const sync = () => {
          const r = el.getBoundingClientRect();
          if (r.width < 1 || r.height < 1) return;
          m.invalidateSize();
          if (!fitted) {
            fitted = true;
            m.fitBounds(INDONESIA_BOUNDS, { animate: false });
            mark();
          }
          if (!announced) {
            announced = true;
            if (!cancelled) setMap(m);
          }
        };
        ro = new ResizeObserver(sync);
        ro.observe(el);
        sync();
      } catch {
        if (!cancelled) cb.current.onFailed();
      }
    })();
    return () => {
      cancelled = true;
      ro?.disconnect();
      created?.remove();
      setMap(null);
    };
  }, []);

  // Lapisan data: dibuat ulang saat data/toggle berubah.
  useEffect(() => {
    if (!map) return;
    const group = L.layerGroup().addTo(map);
    const heats: L.HeatLayer[] = [];
    for (const layer of layers) {
      if (!layer.visible || !layer.points.length) continue;
      const heat = L.heatLayer(toHeatData(layer.points), { radius: heatRadius(map.getZoom()), blur: 22, maxZoom: HEAT_FULL_ZOOM, max: 1, minOpacity: 0.3, gradient: layer.gradient });
      heat.addTo(group);
      heats.push(heat);
      for (const p of layer.points) {
        const tipEl = document.createElement('span');
        tipEl.textContent = tip(p.label, formatNumber(p.weight), layer.unit);
        L.circleMarker([p.lat, p.lng], { radius: 4, weight: 1.5, color: '#ffffff', fillColor: '#2a2438', fillOpacity: 0.8 })
          .bindTooltip(tipEl, { direction: 'top', sticky: true })
          .addTo(group);
      }
    }
    const onZoom = () => heats.forEach((h) => h.setOptions({ radius: heatRadius(map.getZoom()) }));
    map.on('zoomend', onZoom);
    return () => {
      map.off('zoomend', onZoom);
      group.remove();
    };
  }, [map, layers, formatNumber, tip]);

  return <div ref={host} role="region" aria-label={label} className="insights-map h-full w-full bg-[#e6e1d6]" />;
}
