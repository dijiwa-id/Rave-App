import { describe, expect, it } from 'vitest';
import { label } from './label';

describe('label', () => {
  it('memakai peta bila ada, humanisasi bila tidak', () => {
    expect(label({ OPEN: 'Terbuka' }, 'OPEN')).toBe('Terbuka');
    expect(label({}, 'IN_REVIEW')).toBe('In review');
    expect(label({}, null)).toBe('');
  });
});
