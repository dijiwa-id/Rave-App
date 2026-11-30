import { describe, expect, it } from 'vitest';
import { headlineFit } from './headline';

describe('headlineFit (judul header artis)', () => {
  it('nama pendek tetap raksasa, nama panjang mengecil bertahap', () => {
    expect(headlineFit('Lomba Sihir').fontSize).toBe('clamp(52px,9vw,140px)');
    expect(headlineFit('Dewi & The Ampersands').fontSize).toBe('clamp(44px,7vw,112px)');
    expect(headlineFit('Sigur Rós Tribute — Ásgeir Ensemble').fontSize).toBe('clamp(36px,5.2vw,84px)');
    const long = headlineFit('Orkes Melayu Sinar Bulan Purnama Kampung Durian Runtuh Kecamatan Sukamaju Kabupaten Tanah Datar Sumatra Barat Indonesia');
    expect(long.fontSize).toBe('clamp(26px,3.2vw,52px)');
    expect(long.clamped).toBe(true);
    expect(long.maxLines).toBe(4);
  });

  it('kata tunggal sangat panjang ikut memperkecil ukuran', () => {
    expect(headlineFit('Supercalifragilistic').fontSize).not.toBe('clamp(52px,9vw,140px)');
    expect(headlineFit('🔥🔥🔥').fontSize).toBe('clamp(52px,9vw,140px)');
  });

  it('teks kosong/berspasi aman', () => {
    expect(headlineFit('   ').clamped).toBe(false);
  });
});
