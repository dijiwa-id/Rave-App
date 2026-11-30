// Bug-hunt #2: daftar Podcaster (POST /v1/orgs type CREATOR) selalu 400 karena daftar tipe org di IAM tertinggal dari
// skema DB & pengaturan. Daftar kini satu sumber: ORG_TYPES di @rave/domain.
import { describe, expect, it } from 'vitest';
import { ORG_TYPES } from '@rave/domain';
import { authAs, fakeDb, testApp } from '@rave/service-kit/testing';
import { routes } from './routes.js';

const USER = '0190a000-0000-7000-8000-0000000000c1';

function store() {
  return fakeDb((sql, p) => {
    if (sql.startsWith('SELECT 1 FROM orgs WHERE slug')) return [];
    if (sql.startsWith('INSERT INTO orgs')) return [{ id: p[0], type: p[1], name: p[2], slug: p[3], city: p[4], verified: false, artist_id: p[6], created_at: new Date() }];
    if (sql.startsWith('INSERT INTO memberships')) return [];
    return undefined;
  });
}

describe('POST /v1/orgs: jenis organisasi', () => {
  it('ORG_TYPES selaras CHECK orgs.type (migrasi IAM 001)', () => {
    expect([...ORG_TYPES].sort()).toEqual(['ARTIST', 'CREATOR', 'LABEL', 'MANAGEMENT', 'PROMOTOR', 'VENUE']);
  });

  it.each(['CREATOR', 'VENUE', 'PROMOTOR', 'ARTIST'])('%s → 201 + event iam.org.created', async (type) => {
    const f = store();
    const app = await testApp((a) => routes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'POST', url: '/v1/orgs', headers: await authAs({ sub: USER }), payload: { type, name: 'Kanal Obrolan Senja' } });
    expect(r.statusCode).toBe(201);
    expect(r.json().type).toBe(type);
    expect(f.events.map((e) => [e.topic, e.payload.type])).toEqual([['iam.org.created', type]]);
  });

  it('jenis tak dikenal → 400 tanpa event', async () => {
    const f = store();
    const app = await testApp((a) => routes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'POST', url: '/v1/orgs', headers: await authAs({ sub: USER }), payload: { type: 'PODCAST', name: 'Kanal' } });
    expect(r.statusCode).toBe(400);
    expect(f.events).toHaveLength(0);
  });

  // Bug-hunt #8: nama hanya spasi diterima.
  it('nama org hanya spasi → 400; nama dengan spasi tepi disimpan ter-trim', async () => {
    const f = store();
    const app = await testApp((a) => routes(a, { db: f.db } as any));
    const bad = await app.inject({ method: 'POST', url: '/v1/orgs', headers: await authAs({ sub: USER }), payload: { type: 'CREATOR', name: '      ' } });
    expect(bad.statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/v1/orgs', headers: await authAs({ sub: USER }), payload: { type: 'CREATOR', name: '  Kanal Senja  ' } });
    expect(ok.statusCode).toBe(201);
    expect(ok.json().name).toBe('Kanal Senja');
    expect(f.events[0].payload.name).toBe('Kanal Senja');
  });

  it('PATCH /v1/me display_name hanya spasi → 400 tanpa menulis', async () => {
    const f = store();
    const app = await testApp((a) => routes(a, { db: f.db } as any));
    for (const display_name of ['   ', '\t\n', '']) {
      const r = await app.inject({ method: 'PATCH', url: '/v1/me', headers: await authAs({ sub: USER }), payload: { display_name } });
      expect(r.statusCode).toBe(400);
    }
    expect(f.queries.some((q) => q.startsWith('UPDATE users'))).toBe(false);
  });

  it('tanpa token → 401', async () => {
    const f = store();
    const app = await testApp((a) => routes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'POST', url: '/v1/orgs', payload: { type: 'CREATOR', name: 'Kanal' } });
    expect(r.statusCode).toBe(401);
  });
});
