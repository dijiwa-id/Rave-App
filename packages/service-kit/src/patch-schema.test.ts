import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { patchOf } from './patch-schema.js';

const body = z.object({
  title: z.string().min(1),
  description: z.string().default(''),
  explicit: z.boolean().default(false),
  tags: z.array(z.string()).default([]),
  kind: z.enum(['A', 'B']).default('A'),
});

describe('patchOf', () => {
  it('field yang tidak dikirim tetap tidak ada (default tidak menimpa data lama)', () => {
    expect(patchOf(body).parse({ title: 'Baru' })).toEqual({ title: 'Baru' });
    expect(patchOf(body).parse({})).toEqual({});
  });

  it('nilai yang dikirim tetap divalidasi', () => {
    expect(patchOf(body).parse({ explicit: true, kind: 'B' })).toEqual({ explicit: true, kind: 'B' });
    expect(() => patchOf(body).parse({ title: '' })).toThrow();
    expect(() => patchOf(body).parse({ kind: 'C' })).toThrow();
  });

  it('bisa dirangkai dengan omit/extend', () => {
    const s = patchOf(body.omit({ kind: true })).extend({ publish: z.boolean().optional() });
    expect(s.parse({ publish: true })).toEqual({ publish: true });
  });

  it('pembanding: .partial() Zod 4 mengisi default (alasan helper ini ada)', () => {
    expect(body.partial().parse({})).toMatchObject({ description: '', explicit: false });
  });
});
