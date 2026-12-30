// Job transcode + QC end-to-end (Postgres ASLI + ffmpeg asli): QC sekali per upload, hasil tersimpan di audio_meta,
// rendisi lossless on-demand dibuat pada resolusi EFEKTIF (bukan label hi-res palsu), dan backfill upload lama.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { migrate, settings, uuidv7, type Db } from '@rave/service-kit';

const PG_URL = process.env.RAVE_PG_TEST_URL;
const DIR = mkdtempSync(join(tmpdir(), 'rave-tq-'));
process.env.UPLOAD_DIR = DIR; // dibaca saat modul storage dimuat → harus sebelum impor audio.js

describe.skipIf(!PG_URL)('catalog: transcode + QC (Postgres & ffmpeg asli)', () => {
  const schema = `tq_${process.pid}_${Date.now()}`;
  let pool: pg.Pool;
  let db: Db;
  let mod: typeof import('./audio.js');
  const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as any;
  const U1 = uuidv7();
  const U2 = uuidv7();
  const row = async (id: string) => (await pool.query(`SELECT audio_meta, renditions, transcode_status FROM uploads WHERE id=$1`, [id])).rows[0];

  async function addUpload(id: string, name: string, args: string[]) {
    execFileSync(mod.ffmpegPath()!, ['-hide_banner', '-loglevel', 'error', '-y', ...args, join(DIR, name)]);
    const meta = await mod.probeAudio(join(DIR, name));
    await pool.query(
      `INSERT INTO uploads (id, user_id, kind, filename, content_type, size, stored_name, completed_at, audio_meta, transcode_status, purpose)
       VALUES ($1,$2,'audio',$3,'audio/wav',1,$3,now(),$4,'pending','release')`,
      [id, uuidv7(), name, JSON.stringify(meta)],
    );
  }

  beforeAll(async () => {
    mod = await import('./audio.js');
    pool = new pg.Pool({ connectionString: PG_URL, max: 4, options: `-c search_path=${schema},public` });
    await pool.query(`CREATE SCHEMA ${schema}`);
    db = {
      pool,
      schema,
      query: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows,
      one: async (sql: string, params?: unknown[]) => (await pool.query(sql, params as any[])).rows[0] ?? null,
      tx: async (fn: any) => {
        const c = await pool.connect();
        try {
          await c.query('BEGIN');
          const out = await fn(c);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        } finally {
          c.release();
        }
      },
      close: async () => pool.end(),
    } as Db;
    await migrate(db, new URL('../migrations/', import.meta.url), () => {});
    settings.apply({ 'transcoding.enabled': true, 'transcoding.qc_enabled': true });
    // Hi-res PALSU 24/96 (derau 44,1 kHz di-upsample), 30 dtk.
    await addUpload(U1, 'fake96.wav', ['-f', 'lavfi', '-i', 'anoisesrc=d=30:c=white:r=44100:a=0.2:seed=2', '-af', 'aresample=96000', '-ac', '2', '-c:a', 'pcm_s24le']);
  }, 120_000);
  afterAll(async () => {
    await pool?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await pool?.end();
    rmSync(DIR, { recursive: true, force: true });
  });

  it('transcode: QC & loudness tersimpan sekali; rendisi lossy dibuat; FLAC tidak (on_demand, bukan master yang bisa dipakai ulang)', async () => {
    await mod.transcodeJob.run({ db, log } as any);
    const r = await row(U1);
    expect(r.transcode_status).toBe('done');
    expect(r.audio_meta.qc.version).toBe(1);
    expect(r.audio_meta.qc.flags).toContain('upsampled_rate');
    expect(r.audio_meta.effective_sample_rate).toBeLessThanOrEqual(48_000);
    expect(Number.isFinite(r.audio_meta.loudness.integrated_lufs)).toBe(true);
    expect(Object.keys(r.renditions).sort()).toEqual(['high', 'low', 'normal']);
    for (const q of Object.values<any>(r.renditions)) {
      expect(existsSync(join(DIR, q.url.split('/').pop()))).toBe(true);
      expect(Number.isFinite(q.true_peak_dbtp)).toBe(true);
    }
  }, 120_000);

  it('lossless on-demand dibuat pada resolusi efektif (≤ 16/44,1 sesuai plafon default), bukan 24/96', async () => {
    expect(await mod.requestLossless(db as any, U1)).toBe(true);
    await mod.transcodeJob.run({ db, log } as any);
    const r = await row(U1);
    expect(r.renditions.lossless.codec_label).toBe('FLAC 16/44.1');
    expect(r.audio_meta.qc.analyzed_s).toBeGreaterThan(0); // QC tidak diulang (objek yang sama dipakai)
  }, 120_000);

  it('backfill: upload lama tanpa qc dianalisis satu per putaran, berkas hilang tidak diulang', async () => {
    await addUpload(U2, 'real96.wav', ['-f', 'lavfi', '-i', 'anoisesrc=d=20:c=white:r=96000:a=0.2:seed=1', '-ac', '2', '-c:a', 'pcm_s24le']);
    await pool.query(`UPDATE uploads SET transcode_status='done', audio_meta = audio_meta - 'qc' WHERE id=$1`, [U2]);
    await mod.qcBackfillJob.run({ db, log } as any);
    const r = await row(U2);
    expect(r.audio_meta.qc.version).toBe(1);
    expect(r.audio_meta.qc.flags).not.toContain('upsampled_rate');
    // Berkas hilang → qc parsial tersimpan, tidak dianalisis ulang selamanya.
    const U3 = uuidv7();
    await pool.query(
      `INSERT INTO uploads (id, user_id, kind, filename, content_type, size, stored_name, completed_at, audio_meta, transcode_status, purpose)
       VALUES ($1,$2,'audio','hilang.wav','audio/wav',1,'hilang.wav',now(),$3,'done','release')`,
      [U3, uuidv7(), JSON.stringify({ format: 'wav', codec: 'pcm_s16le', lossless: true, sample_rate: 44100, bit_depth: 16, channels: 2, bitrate_kbps: 0, duration_ms: 1000 })],
    );
    await mod.qcBackfillJob.run({ db, log } as any);
    expect((await row(U3)).audio_meta.qc.flags).toContain('analysis_partial');
    await mod.qcBackfillJob.run({ db, log } as any); // tidak ada lagi yang perlu dianalisis → tanpa galat
  }, 120_000);

  it('backfill true peak: hanya mengisi yang belum diukur, berkas hilang → null dan tidak diulang', async () => {
    const before = (await row(U1)).renditions;
    await pool.query(
      `UPDATE uploads SET renditions = (renditions #- '{low,true_peak_dbtp}' #- '{normal,true_peak_dbtp}') || '{"high":{"url":"/v1/catalog/media/tidak-ada.high.m4a","codec_label":"AAC 320"}}' WHERE id=$1`,
      [U1],
    );
    await mod.renditionPeakBackfillJob.run({ db, log } as any);
    const r = (await row(U1)).renditions;
    expect(r.low).toEqual(before.low);
    expect(r.normal).toEqual(before.normal);
    expect(r.lossless).toEqual(before.lossless);
    expect(r.high).toEqual({ url: '/v1/catalog/media/tidak-ada.high.m4a', codec_label: 'AAC 320', true_peak_dbtp: null });
    const logged: unknown[] = [];
    await mod.renditionPeakBackfillJob.run({ db, log: { ...log, info: (o: unknown) => logged.push(o) } } as any);
    expect(logged).toEqual([]); // antrean kosong
  }, 120_000);
});
