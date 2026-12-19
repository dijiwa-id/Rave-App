import { afterEach, describe, expect, it, vi } from 'vitest';
import { settings } from './settings.js';
import { assertEscrowTerms, requireEscrowTerms } from './escrow-terms.js';

const req = (v?: unknown) => ({ body: v === undefined ? {} : { accept_escrow_terms_version: v }, ip: '10.0.0.1', headers: { 'user-agent': 'ua' }, user: { sub: 'u1' } });
const tx = () => ({ query: vi.fn(async () => ({ rows: [] })) });

describe('S&K Escrow (#115 D)', () => {
  afterEach(() => settings.apply({ 'legal.escrow_terms_version': '' }));

  it('versi kosong → no-op: tanpa galat, tanpa tulis DB', async () => {
    const t = tx();
    expect(assertEscrowTerms(req())).toBe('');
    await expect(requireEscrowTerms(t as any, req(), { action: 'booking.cancel', entity: 'booking', entityId: 'b' })).resolves.toBe('');
    expect(t.query).not.toHaveBeenCalled();
  });

  it('versi terisi: tidak ada/salah/bukan string → 422 ESCROW_TERMS_REQUIRED + versi aktif, tanpa tulis', async () => {
    settings.apply({ 'legal.escrow_terms_version': '2.0' });
    const t = tx();
    for (const v of [undefined, '', '1.0', 2.0, null, ['2.0']]) {
      await expect(requireEscrowTerms(t as any, req(v), { action: 'escrow.pay', entity: 'invoice', entityId: 'i' })).rejects.toMatchObject({
        status: 422,
        extra: { code: 'ESCROW_TERMS_REQUIRED', escrow_terms_version: '2.0' },
      });
    }
    expect(t.query).not.toHaveBeenCalled();
  });

  it('versi cocok → satu baris audit_logs (versi, aksi, peran, UA, IP)', async () => {
    settings.apply({ 'legal.escrow_terms_version': '2.0' });
    const t = tx();
    await requireEscrowTerms(t as any, req(' 2.0 '), { action: 'offer.send', entity: 'booking', entityId: 'b1', role: 'promotor' });
    expect(t.query).toHaveBeenCalledTimes(1);
    const [sql, p] = t.query.mock.calls[0] as unknown as [string, unknown[]];
    expect(sql).toContain('audit_logs');
    expect(p.slice(0, 4)).toEqual(['u1', 'escrow_terms.accept', 'booking', 'b1']);
    expect(JSON.parse(p[4] as string)).toMatchObject({ version: '2.0', action: 'offer.send', role: 'promotor', user_agent: 'ua', text_sha256: null });
    expect(p[5]).toBe('10.0.0.1');
  });
});
