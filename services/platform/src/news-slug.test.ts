// Bug-hunt #3: berita dengan judul panjang tak bisa dibuka (414) — slug otomatis s.d. 120 karakter melebihi batas
// parameter path bawaan Fastify (100). Service-kit kini memakai MAX_PARAM_LENGTH untuk semua service.
import { describe, expect, it } from 'vitest';
import { NEWS_LIMITS, slugify } from '@rave/domain/news';
import { MAX_PARAM_LENGTH } from '@rave/service-kit';
import { fakeDb, testApp } from '@rave/service-kit/testing';
import { newsRoutes } from './news.js';

const longSlug = slugify('Festival musik independen terbesar di Indonesia timur kembali digelar dengan deretan artis lintas genre dan panggung baru'.repeat(2));

function store() {
  const article = {
    id: '0190a000-0000-7000-8000-0000000000d1',
    slug: longSlug,
    category: 'industri',
    content: { id: { title: 'Judul panjang', excerpt: 'r', image_alt: '', body: [{ p: 'isi' }] }, en: null },
    image_url: null,
    author: 'Redaksi',
    published_at: new Date('2026-11-01'),
    read_min: 1,
    featured: false,
    updated_at: new Date('2026-11-01'),
  };
  return fakeDb((sql, p) => {
    if (sql.startsWith('SELECT * FROM news_articles WHERE slug = $1')) return p[0] === article.slug ? [article] : [];
    if (sql.startsWith('SELECT * FROM news_articles WHERE status')) return [];
    return undefined;
  });
}

describe('GET /v1/platform/news/:slug — slug panjang', () => {
  it('batas parameter path ≥ panjang slug maksimum berita', () => {
    expect(MAX_PARAM_LENGTH).toBeGreaterThanOrEqual(NEWS_LIMITS.slug);
  });

  it('slug 120 karakter (lebih dari 100) → 200, bukan 414', async () => {
    expect(longSlug.length).toBeGreaterThan(100);
    expect(longSlug.length).toBeLessThanOrEqual(NEWS_LIMITS.slug);
    const f = store();
    const app = await testApp((a) => newsRoutes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'GET', url: `/v1/platform/news/${longSlug}` });
    expect(r.statusCode).toBe(200);
    expect(r.json().slug).toBe(longSlug);
  });

  it('slug di atas batas berita → 404 (validasi), bukan 414', async () => {
    const f = store();
    const app = await testApp((a) => newsRoutes(a, { db: f.db } as any));
    const r = await app.inject({ method: 'GET', url: `/v1/platform/news/${'a'.repeat(200)}` });
    expect(r.statusCode).toBe(404);
  });
});
