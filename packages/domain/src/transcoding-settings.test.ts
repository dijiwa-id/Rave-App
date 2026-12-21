import { describe, expect, it } from 'vitest';
import { LEGACY_LABEL, LOSSY_PROFILE, RENDITION_SETTING } from './audio.js';
import { SETTINGS_BY_KEY, settingDefaults } from './settings.js';

// Audit audio 2026-12-21 (P1-5, P2-4): bawaan ramah VPS 2 GB dan label yang sesuai perilaku nyata.
describe('pengaturan transcoding', () => {
  it('job paralel bawaan 1 (VPS 2 GB)', () => {
    expect(settingDefaults()['transcoding.max_concurrent_jobs']).toBe(1);
  });

  it('target loudness & batas true peak SUDAH dipakai → tidak bertanda "Disiapkan"', () => {
    for (const k of ['transcoding.loudness_target_lufs', 'transcoding.true_peak_dbtp']) {
      expect(SETTINGS_BY_KEY[k].planned, k).toBeUndefined();
      expect(SETTINGS_BY_KEY[k].description, k).not.toMatch(/belum dipakai|butuh worker/i);
    }
  });

  it('segmen HLS memang belum dipakai → tetap bertanda, tanpa klaim "butuh worker"', () => {
    const d = SETTINGS_BY_KEY['transcoding.segment_seconds'];
    expect(d.planned).toMatch(/belum dipakai/i);
    expect(d.planned).not.toMatch(/butuh worker/i);
  });

  it('sample rate minimum ditolak saat unggah, bukan saat QC', () => {
    expect(SETTINGS_BY_KEY['transcoding.min_sample_rate_hz'].description).toMatch(/unggah/i);
    expect(SETTINGS_BY_KEY['transcoding.min_sample_rate_hz'].description).not.toMatch(/saat QC/i);
  });

  it('kunci lama aac_48 = AAC 64 kbps, dan label cadangan konsisten dengan profil encoder', () => {
    expect(RENDITION_SETTING.aac_48).toBe('low');
    expect(LOSSY_PROFILE.low.kbps).toBe(64);
    expect(LEGACY_LABEL.low).toBe(LOSSY_PROFILE.low.label);
    expect(SETTINGS_BY_KEY['transcoding.renditions'].description).toMatch(/AAC 64/);
  });
});
