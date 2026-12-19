import { describe, expect, it } from 'vitest';
import { CITY_COORDS_FOR_TEST, ID_BBOX, PROVINCES, cityCoords, canonicalCity, cityLabel, normalizePlace, provinceCodeForCity, provinceName } from './geo-id.js';

describe('geo-id: kota → provinsi BPS', () => {
  it('38 provinsi dengan kode unik 2 digit', () => {
    expect(PROVINCES).toHaveLength(38);
    expect(new Set(PROVINCES.map((p) => p.code)).size).toBe(38);
    for (const p of PROVINCES) expect(p.code).toMatch(/^\d{2}$/);
  });

  it('seluruh pilihan kota di profil web terpetakan (kecuali "Lainnya")', () => {
    const picks: Record<string, string> = {
      Jakarta: '31', Bandung: '32', Yogyakarta: '34', Surabaya: '35', Malang: '35', Bali: '51', Medan: '12', Semarang: '33', Makassar: '73', Solo: '33', Palembang: '16',
    };
    for (const [city, code] of Object.entries(picks)) expect(provinceCodeForCity(city), city).toBe(code);
    expect(provinceCodeForCity('Lainnya')).toBeNull();
  });

  it('normalisasi: huruf besar, spasi, awalan Kota/Kab., diakritik, alias', () => {
    expect(provinceCodeForCity('  KOTA   Bandung ')).toBe('32');
    expect(provinceCodeForCity('Kab. Sleman')).toBe('34');
    expect(provinceCodeForCity('kabupaten Badung')).toBe('51');
    expect(provinceCodeForCity('Jogja')).toBe('34');
    expect(provinceCodeForCity('Jakarta Selatan')).toBe('31');
    expect(provinceCodeForCity('Dénpasar')).toBe('51');
    expect(provinceCodeForCity('Kota Tangerang Selatan')).toBe('36');
  });

  it('"kota, provinsi" memakai bagian yang dikenali; provinsi dikenali langsung', () => {
    expect(provinceCodeForCity('Lembang, Jawa Barat')).toBe('32');
    expect(provinceCodeForCity('Nowhere, Jawa Timur')).toBe('35');
    expect(provinceCodeForCity('Papua Barat Daya')).toBe('96');
  });

  it('tidak dikenal / kosong / injeksi → null tanpa melempar', () => {
    for (const v of [null, undefined, '', '   ', 'Lainnya', 'Tokyo', "'; DROP TABLE users;--", 'x'.repeat(5000)]) expect(provinceCodeForCity(v as any)).toBeNull();
  });

  it('provinceName & normalizePlace', () => {
    expect(provinceName('31')).toBe('DKI Jakarta');
    expect(provinceName('99')).toBeNull();
    expect(normalizePlace('Kota Adm. Jakarta Pusat')).toBe('jakarta pusat');
  });
});

describe('koordinat kota (heatmap)', () => {
  it('semua koordinat dalam bbox Indonesia, 2 desimal, tanpa duplikat kunci berbeda nilai', () => {
    const entries = Object.entries(CITY_COORDS_FOR_TEST);
    expect(entries.length).toBeGreaterThan(150);
    for (const [name, [lat, lng]] of entries) {
      expect(lat, name).toBeGreaterThanOrEqual(ID_BBOX.minLat);
      expect(lat, name).toBeLessThanOrEqual(ID_BBOX.maxLat);
      expect(lng, name).toBeGreaterThanOrEqual(ID_BBOX.minLng);
      expect(lng, name).toBeLessThanOrEqual(ID_BBOX.maxLng);
      expect(Math.round(lat * 100) / 100, name).toBe(lat);
      expect(Math.round(lng * 100) / 100, name).toBe(lng);
      expect(name, name).toBe(normalizePlace(name));
    }
  });
  it('kota berkoordinat harus punya provinsi; seluruh pilihan kota profil punya titik', () => {
    for (const name of Object.keys(CITY_COORDS_FOR_TEST)) expect(provinceCodeForCity(name), name).not.toBeNull();
    for (const c of ['Jakarta', 'Bandung', 'Yogyakarta', 'Surabaya', 'Malang', 'Bali', 'Medan', 'Semarang', 'Makassar', 'Solo', 'Palembang']) expect(cityCoords(c), c).not.toBeNull();
  });
  it('normalisasi & tidak dikenal', () => {
    expect(cityCoords('Kota Bandung')).toEqual([-6.91, 107.61]);
    expect(cityCoords('Jogja')).toEqual(cityCoords('yogyakarta'));
    for (const v of [null, '', 'Lainnya', 'Tokyo']) expect(cityCoords(v as any)).toBeNull();
  });
});

describe('kunci kota kanonik', () => {
  it('varian penulisan → satu kunci kamus; alias berkoordinat sama digabung', () => {
    for (const v of ['Bandung', 'kota bandung', '  KOTA  BANDUNG ', 'Bandung, Jawa Barat', 'bandung jawa barat', 'Kota Bandung, Jabar']) expect(canonicalCity(v), v).toBe('bandung');
    for (const v of ['Jogja', 'yogya', 'Yogyakarta', 'kota yogyakarta', 'Yogyakarta, DI Yogyakarta']) expect(canonicalCity(v), v).toBe('yogyakarta');
    expect(canonicalCity('Solo')).toBe('surakarta');
    expect(cityLabel('bandar lampung')).toBe('Bandar Lampung');
  });
  it('akhiran provinsi tetap menghasilkan provinsi & koordinat', () => {
    expect(provinceCodeForCity('bandung jawa barat')).toBe('32');
    expect(cityCoords('bandung jawa barat')).toEqual([-6.91, 107.61]);
    expect(cityCoords('Kota, Jawa Barat')).toBeNull();
  });
  it('hanya nama provinsi / tak dikenal / teks bebas → null (tidak pernah mengembalikan input)', () => {
    for (const v of ['Jawa Barat', 'Lainnya', 'Tokyo', 'Jl. Merdeka 5 rumah saya', '', null]) expect(canonicalCity(v as any), String(v)).toBeNull();
  });
  it('setiap hasil kanonik adalah nama kamus yang punya provinsi', () => {
    for (const name of Object.keys(CITY_COORDS_FOR_TEST)) {
      const c = canonicalCity(name)!;
      expect(c, name).toBeTruthy();
      expect(provinceCodeForCity(c), c).not.toBeNull();
    }
  });
});

describe('alias kota kanonik (#120)', () => {
  it('seluruh wilayah DKI → jakarta (satu titik heat)', () => {
    for (const v of ['DKI Jakarta', 'Jakarta Raya', 'jakarta', 'Jakarta Pusat', 'Jakarta Utara', 'jakarta barat', 'Kota Jakarta Selatan', 'Jakarta Timur', 'jaksel', 'Jakarta Selatan, DKI Jakarta']) {
      expect(canonicalCity(v), v).toBe('jakarta');
      expect(cityCoords(v), v).toEqual([-6.2, 106.82]);
      expect(provinceCodeForCity(v), v).toBe('31');
    }
  });
  it('Kab./Kabupaten X → X; alias umum lain', () => {
    expect(canonicalCity('Kab. Sleman')).toBe('sleman');
    expect(canonicalCity('Kabupaten Badung')).toBe('badung');
    expect(canonicalCity('DIY')).toBe('yogyakarta');
    expect(canonicalCity('Kota SBY')).toBe('surabaya');
    expect(canonicalCity('Kabupaten Tidak Ada')).toBeNull();
  });
});
