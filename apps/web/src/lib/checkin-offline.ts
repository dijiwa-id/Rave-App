/**
 * Check-in offline untuk perangkat gate (#26 tahap 2).
 *
 * Alur: staf mengunduh paket (`GET /v1/ticketing/events/:id/checkin-pack`) saat masih ada koneksi → paket berisi kunci
 * gerbang per tiket (bukan secret tiket) + status. Saat koneksi putus, scan divalidasi di perangkat (kode berputar,
 * tiket milik event, belum masuk di perangkat ini) lalu diantrekan. Begitu online, antrean dikirim ke
 * `POST /v1/ticketing/events/:id/checkin-sync` (idempoten per client_id); konflik antar-gate dilaporkan server.
 *
 * Batasan yang disengaja: dua gate yang sama-sama offline bisa meloloskan tiket yang sama — terdeteksi saat sinkron
 * sebagai konflik (DUPLICATE). Paket kedaluwarsa (valid_until) tidak dipakai.
 */
import { parseTicketPayload, verifyRotatingCode } from './ticket-code';

export interface PackTicket {
  id: string;
  k: string;
  holder_name: string;
  type_name: string;
  status: 'VALID' | 'CHECKED_IN';
  checked_in_at: string | null;
  gate: string | null;
}
export interface CheckinPack {
  v: 1;
  event_id: string;
  generated_at: string;
  valid_until: string;
  step_seconds: number;
  tickets: PackTicket[];
}
export interface QueuedScan {
  client_id: string;
  event_id: string;
  payload: string;
  gate: string;
  scanned_at: string;
  /** Hasil validasi lokal (yang dilihat petugas saat itu). */
  local_ok: boolean;
}
export type OfflineReason = 'INVALID' | 'WRONG_EVENT' | 'DUPLICATE' | 'EXPIRED_CODE' | 'PACK_EXPIRED';
export interface OfflineResult {
  ok: boolean;
  reason?: OfflineReason;
  ticket?: { id: string; holder_name: string; type_name: string; checked_in_at?: string | null; gate?: string | null };
}

/** Indeks paket + tiket yang sudah diloloskan perangkat ini (offline) agar scan ulang langsung DUPLICATE. */
export interface PackIndex {
  pack: CheckinPack;
  byId: Map<string, PackTicket>;
  admittedHere: Map<string, { at: string; gate: string }>;
}
export function indexPack(pack: CheckinPack, admitted: QueuedScan[] = []): PackIndex {
  const byId = new Map(pack.tickets.map((t) => [t.id.toLowerCase(), t]));
  const admittedHere = new Map<string, { at: string; gate: string }>();
  for (const s of admitted) {
    if (!s.local_ok) continue;
    const p = parseTicketPayload(s.payload);
    if (p) admittedHere.set(p.ticketId, { at: s.scanned_at, gate: s.gate });
  }
  return { pack, byId, admittedHere };
}

export const packUsable = (pack: CheckinPack | null | undefined, now = Date.now()) => !!pack && new Date(pack.valid_until).getTime() > now;

/** Validasi satu scan tanpa jaringan. Tidak mengubah `idx` — pemanggil mencatat scan yang lolos lewat `admit`. */
export async function validateOffline(idx: PackIndex, payload: string, atMs = Date.now()): Promise<OfflineResult> {
  if (!packUsable(idx.pack, atMs)) return { ok: false, reason: 'PACK_EXPIRED' };
  const p = parseTicketPayload(payload);
  if (!p) return { ok: false, reason: 'INVALID' };
  const t = idx.byId.get(p.ticketId);
  // Tiket tidak ada di paket: bukan milik event ini, sudah direfund, atau terbit setelah paket diunduh.
  if (!t) return { ok: false, reason: 'WRONG_EVENT' };
  const info = { id: t.id, holder_name: t.holder_name, type_name: t.type_name };
  const here = idx.admittedHere.get(p.ticketId);
  if (here) return { ok: false, reason: 'DUPLICATE', ticket: { ...info, checked_in_at: here.at, gate: here.gate } };
  if (t.status === 'CHECKED_IN') return { ok: false, reason: 'DUPLICATE', ticket: { ...info, checked_in_at: t.checked_in_at, gate: t.gate } };
  if (!(await verifyRotatingCode(t.k, p.code, atMs))) return { ok: false, reason: 'EXPIRED_CODE', ticket: info };
  return { ok: true, ticket: info };
}

export function admit(idx: PackIndex, payload: string, at: string, gate: string) {
  const p = parseTicketPayload(payload);
  if (p) idx.admittedHere.set(p.ticketId, { at, gate });
}

// ---------------- Penyimpanan perangkat (IndexedDB) ----------------
const DB = 'rave-checkin';
const STORES = { packs: 'packs', queue: 'queue', done: 'done' } as const;

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => {
      const db = r.result;
      db.createObjectStore(STORES.packs, { keyPath: 'event_id' });
      db.createObjectStore(STORES.queue, { keyPath: 'client_id' }).createIndex('event', 'event_id');
      // Scan offline yang sudah tersinkron (tetap diingat sampai paket diganti agar scan ulang di perangkat ini DUPLICATE).
      db.createObjectStore(STORES.done, { keyPath: 'client_id' }).createIndex('event', 'event_id');
    };
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function tx<T>(store: string, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const t = db.transaction(store, mode);
    const req = fn(t.objectStore(store));
    t.oncomplete = () => {
      db.close();
      resolve(req ? (req.result as T) : undefined);
    };
    t.onerror = () => {
      db.close();
      reject(t.error);
    };
  });
}
const byEvent = (store: string, eventId: string) => tx<QueuedScan[]>(store, 'readonly', (s) => s.index('event').getAll(eventId)).then((r) => r ?? []);

export const offlineStore = {
  savePack: (p: CheckinPack) => tx(STORES.packs, 'readwrite', (s) => s.put(p)),
  loadPack: (eventId: string) => tx<CheckinPack>(STORES.packs, 'readonly', (s) => s.get(eventId)),
  /** Hapus paket + riwayat scan tersinkron event (mis. saat berganti perangkat/petugas). Antrean belum terkirim tidak dihapus. */
  async dropPack(eventId: string) {
    await tx(STORES.packs, 'readwrite', (s) => s.delete(eventId));
    for (const d of await byEvent(STORES.done, eventId)) await tx(STORES.done, 'readwrite', (s) => s.delete(d.client_id));
  },
  enqueue: (s: QueuedScan) => tx(STORES.queue, 'readwrite', (st) => st.put(s)),
  pending: (eventId: string) => byEvent(STORES.queue, eventId),
  synced: (eventId: string) => byEvent(STORES.done, eventId),
  async markSynced(scans: QueuedScan[]) {
    for (const s of scans) {
      await tx(STORES.done, 'readwrite', (st) => st.put(s));
      await tx(STORES.queue, 'readwrite', (st) => st.delete(s.client_id));
    }
  },
};

/** Id perangkat gate yang stabil (dikirim saat sinkron untuk audit). */
export function deviceId(): string {
  const KEY = 'rave-gate-device';
  try {
    let id = localStorage.getItem(KEY);
    if (!id) {
      id = `web-${crypto.randomUUID()}`;
      localStorage.setItem(KEY, id);
    }
    return id;
  } catch {
    return `web-${crypto.randomUUID()}`;
  }
}
