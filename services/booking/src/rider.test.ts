// Bug-hunt #4: rider EPK dulu `record<unknown>` — string untuk backline dll diterima lalu membuat Studio/EPK gagal render.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@rave/service-kit', async (orig) => ({
  ...(await orig<typeof import('@rave/service-kit')>()),
  callService: vi.fn(async () => {
    throw new Error('offline');
  }),
}));

import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { normalizeRider, riderSchema } from './rider.js';
import { artistRoutes } from './routes-artist.js';

const ARTIST = '0190a000-0000-7000-8000-0000000000f1';
const OTHER = '0190a000-0000-7000-8000-0000000000f2';
const USER = '0190a000-0000-7000-8000-0000000000f3';

const VALID = {
  personnel: { performers: 4, crew: 2, total_travel: 6 },
  stage: { min_width_m: 6, min_depth_m: 4, riser: ['drum 2x2m'] },
  pa_system: { min_spl_db: 100, foh_console: ['Yamaha CL5', 'setara'] },
  monitors: { wedges: 4, iem_channels: 0 },
  backline: [{ item: 'Drum kit', spec: '5-pc', substitutable: true }],
  input_list: [{ ch: 1, source: 'Kick', mic: 'Beta 91A' }],
  soundcheck_minutes: 45,
  hospitality: { green_room: true, meals: 6, hotel_rooms: 0, transport: 'minivan' },
};

describe('riderSchema (input ketat)', () => {
  it('bentuk editor Studio lolos apa adanya', () => {
    expect(riderSchema.parse(VALID)).toEqual(VALID);
  });
  it.each([
    ['backline string', { backline: 'Drum kit, bass amp' }],
    ['foh_console string', { pa_system: { foh_console: 'Yamaha CL5' } }],
    ['riser string', { stage: { riser: 'drum riser' } }],
    ['input_list string', { input_list: 'Kick, Snare' }],
    ['angka berupa teks', { personnel: { performers: 'empat' } }],
    ['angka negatif', { monitors: { wedges: -1 } }],
  ])('%s → ditolak', (_n, body) => {
    expect(riderSchema.safeParse(body).success).toBe(false);
  });
  it('baris backline kosong dari editor dibuang, bukan ditolak', () => {
    expect(riderSchema.parse({ backline: [{ item: '', spec: '', substitutable: true }, { item: 'Bass amp' }] }).backline).toEqual([
      { item: 'Bass amp', spec: '', substitutable: true },
    ]);
  });
});

describe('normalizeRider (data lama saat dibaca)', () => {
  it('string → daftar, angka teks → angka, bentuk rusak dibuang', () => {
    expect(
      normalizeRider({
        backline: 'Drum kit',
        input_list: ['Kick', { ch: '2', source: 'Snare', mic: 'SM57' }],
        stage: { riser: 'drum riser', min_width_m: '8' },
        pa_system: { foh_console: 'Yamaha CL5', min_spl_db: 'keras' },
        monitors: 'banyak',
        hospitality: { green_room: 'ya', meals: 6, transport: 'van' },
        soundcheck_minutes: '60',
        sampah: { x: 1 },
      }),
    ).toEqual({
      backline: [{ item: 'Drum kit', spec: '', substitutable: true }],
      input_list: [
        { ch: 1, source: 'Kick', mic: '' },
        { ch: 2, source: 'Snare', mic: 'SM57' },
      ],
      stage: { min_width_m: 8, riser: ['drum riser'] },
      pa_system: { foh_console: ['Yamaha CL5'] },
      hospitality: { meals: 6, transport: 'van' },
      soundcheck_minutes: 60,
    });
  });
  it('rider valid tidak berubah; bukan objek → {}', () => {
    expect(normalizeRider(VALID)).toEqual(VALID);
    expect(normalizeRider('rider')).toEqual({});
    expect(normalizeRider(null)).toEqual({});
  });
  it('hasil normalisasi selalu lolos skema ketat', () => {
    expect(riderSchema.safeParse(normalizeRider({ backline: ['a', 'b'], input_list: 'x', stage: { riser: 'r' } })).success).toBe(true);
  });
});

describe('EPK API: rider', () => {
  function store(rider: unknown) {
    const epk: any = { artist_id: ARTIST, content: { bio_short: '', rider }, contact: {}, updated_at: new Date() };
    return fakeDb((sql, p) => {
      if (sql.startsWith('SELECT * FROM artists WHERE id')) return p[0] === ARTIST ? [{ id: ARTIST, slug: 'a', name: 'A', updated_at: new Date() }] : [];
      if (sql.startsWith('SELECT * FROM epk WHERE artist_id')) return [epk];
      if (sql.startsWith('INSERT INTO epk')) return (epk.content = JSON.parse(p[1])), [];
      if (sql.startsWith('SELECT')) return [];
      return undefined;
    });
  }
  const manager = () => authAs({ sub: USER, roles: ['artist'], orgs: [{ id: OTHER, type: 'ARTIST', role: 'OWNER', artistId: ARTIST }] as any });

  it('GET: rider lama berisi string dinormalisasi', async () => {
    const f = store({ backline: 'Drum kit', pa_system: { foh_console: 'CL5' } });
    const app = await testApp((a) => artistRoutes(a, { db: f.db, log: { warn() {} } } as any));
    const r = await app.inject({ method: 'GET', url: `/v1/booking/artists/${ARTIST}/epk` });
    expect(r.statusCode).toBe(200);
    expect(r.json().rider).toEqual({ backline: [{ item: 'Drum kit', spec: '', substitutable: true }], pa_system: { foh_console: ['CL5'] } });
  });

  it('PUT: backline string → 400, tidak tersimpan', async () => {
    const f = store({});
    const app = await testApp((a) => artistRoutes(a, { db: f.db, log: { warn() {} } } as any));
    const r = await app.inject({ method: 'PUT', url: `/v1/booking/artists/${ARTIST}/epk`, headers: await manager(), payload: { rider: { backline: 'Drum kit' } } });
    expect(r.statusCode).toBe(400);
    expect(f.queries.some((q) => q.startsWith('INSERT INTO epk'))).toBe(false);
  });

  it('PUT: rider valid tersimpan', async () => {
    const f = store({});
    const app = await testApp((a) => artistRoutes(a, { db: f.db, log: { warn() {} } } as any));
    const r = await app.inject({ method: 'PUT', url: `/v1/booking/artists/${ARTIST}/epk`, headers: await manager(), payload: { rider: VALID } });
    expect(r.statusCode).toBe(200);
    expect(r.json().rider).toEqual(VALID);
  });

  // Bug-hunt #8: anggota EPK dengan nama hanya spasi tidak disimpan; nama di-trim.
  it('PUT: anggota bernama spasi dibuang, nama di-trim', async () => {
    const f = store({});
    const app = await testApp((a) => artistRoutes(a, { db: f.db, log: { warn() {} } } as any));
    const r = await app.inject({
      method: 'PUT',
      url: `/v1/booking/artists/${ARTIST}/epk`,
      headers: await manager(),
      payload: { members: [{ name: '   ', role: 'Drum' }, { name: '  Raka ', role: ' Vokal ' }] },
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().members).toEqual([{ name: 'Raka', role: 'Vokal' }]);
  });

  it('PUT: bukan pengelola artis → 403', async () => {
    const f = store({});
    const app = await testApp((a) => artistRoutes(a, { db: f.db, log: { warn() {} } } as any));
    const r = await app.inject({ method: 'PUT', url: `/v1/booking/artists/${ARTIST}/epk`, headers: await authAs({ sub: USER }), payload: { rider: VALID } });
    expect(r.statusCode).toBe(403);
  });
});
