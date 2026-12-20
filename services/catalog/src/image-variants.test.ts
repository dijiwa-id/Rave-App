// Varian gambar: negative cache untuk sampul gagal-encode + fallback bila antrean penuh (#114).
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'imgvar-'));
const log = join(dir, 'calls.log');
const fake = join(dir, 'fake-ffmpeg.sh');
// ffmpeg palsu: catat pemanggilan, tidur sebentar, lalu gagal (kode 1).
writeFileSync(fake, `#!/bin/sh\necho x >> "${log}"\nsleep 0.3\nexit 1\n`);
chmodSync(fake, 0o755);
writeFileSync(log, '');
process.env.FFMPEG_PATH = fake;
process.env.UPLOAD_DIR = dir;
const calls = () => readFileSync(log, 'utf8').split('\n').filter(Boolean).length;

describe('image-variants', () => {
  let mod: typeof import('./image-variants.js');
  beforeAll(async () => {
    mod = await import('./image-variants.js');
  }, 60_000);

  it('sampul gagal di-encode: dicoba sekali, permintaan berikutnya langsung null tanpa ffmpeg', async () => {
    mod._resetVariantState();
    const before = calls();
    expect(await mod.imageVariant('rusak.jpg', 480)).toBeNull();
    expect(await mod.imageVariant('rusak.jpg', 480)).toBeNull();
    expect(await mod.imageVariant('rusak.jpg', 480)).toBeNull();
    expect(calls() - before).toBe(1);
    // lebar lain = varian lain → dicoba sendiri
    expect(await mod.imageVariant('rusak.jpg', 96)).toBeNull();
    expect(calls() - before).toBe(2);
  });

  it('antrean > MAX_QUEUE: permintaan berlebih langsung null (kirim asli), tidak menunggu ffmpeg', async () => {
    mod._resetVariantState();
    const before = calls();
    const t0 = Date.now();
    const ps = Array.from({ length: 120 }, (_, i) => mod.imageVariant(`banyak-${i}.jpg`, 320));
    // 2 slot berjalan + MAX_QUEUE menunggu = 52 diterima; sisanya langsung selesai (null) tanpa spawn.
    const early = await Promise.race([Promise.all(ps.slice(60)), new Promise((r) => setTimeout(() => r('lambat'), 150))]);
    expect(early).not.toBe('lambat');
    expect(Date.now() - t0).toBeLessThan(250);
    await Promise.all(ps);
    expect(calls() - before).toBe(mod.MAX_QUEUE + 2);
  }, 60_000);
});
