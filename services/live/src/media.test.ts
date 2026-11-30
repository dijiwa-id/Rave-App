import { EventEmitter } from 'node:events';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// ffmpeg tiruan: catat argumen spawn tanpa menjalankan proses apa pun.
const spawned: string[][] = [];
vi.mock('node:child_process', async (orig) => {
  const real = await orig<typeof import('node:child_process')>();
  return {
    ...real,
    spawn: vi.fn((_bin: string, args: string[]) => {
      spawned.push(args);
      const p = new EventEmitter() as EventEmitter & { stderr: EventEmitter; stdin: null; kill: () => void; exitCode: number | null };
      p.stderr = new EventEmitter();
      p.stdin = null;
      p.exitCode = null;
      p.kill = () => {};
      return p;
    }),
  };
});

process.env.LIVE_DIR = mkdtempSync(join(tmpdir(), 'rave-live-test-'));
process.env.FFMPEG_PATH = process.execPath; // berkas yang pasti ada → ffmpegPath() tidak null

let m: typeof import('./media.js');
beforeAll(async () => {
  m = await import('./media.js');
}, 60_000); // impor pertama di /mnt (WSL) bisa lambat

const log = { info: () => {}, warn: () => {}, error: () => {} };
/** Header urutan audio FLV seperti dicache node-media-server: tag 11 byte + payload (byte pertama = soundFormat<<4 | …). */
const flvAudioHeader = (soundFormat: number) => Buffer.concat([Buffer.alloc(11), Buffer.from([(soundFormat << 4) | 0x0f, 0x00, 0x12, 0x10]), Buffer.alloc(4)]);
const audioOf = (args: string[]) => args.slice(args.indexOf('-c:a'), args.indexOf('-f', args.indexOf('-c:a')));

describe('audioArgs — salin vs encode', () => {
  it('AAC → -c:a copy (tanpa encode ulang)', () => {
    expect(m.audioArgs('aac')).toEqual(['-c:a', 'copy']);
  });
  it('bukan AAC / tidak diketahui → encode AAC 128k stereo 44.1 kHz', () => {
    const enc = ['-c:a', 'aac', '-b:a', '128k', '-ar', '44100', '-ac', '2'];
    expect(m.audioArgs('other')).toEqual(enc);
    expect(m.audioArgs('unknown')).toEqual(enc);
  });
});

describe('detectRtmpAudio', () => {
  it('header FLV AAC (soundFormat 10) → aac, apa pun metadata-nya', () => {
    expect(m.detectRtmpAudio(flvAudioHeader(10), 0)).toBe('aac');
    expect(m.detectRtmpAudio(flvAudioHeader(10), 2)).toBe('aac');
  });
  it('header FLV non-AAC (MP3 = 2, Enhanced RTMP ExHeader = 9) → other', () => {
    expect(m.detectRtmpAudio(flvAudioHeader(2), 10)).toBe('other');
    expect(m.detectRtmpAudio(flvAudioHeader(9), undefined)).toBe('other');
  });
  it('tanpa header: metadata non-AAC → other; metadata AAC / kosong → unknown (tunggu header)', () => {
    expect(m.detectRtmpAudio(null, 2)).toBe('other');
    expect(m.detectRtmpAudio(null, 'mp3')).toBe('other');
    expect(m.detectRtmpAudio(null, 10)).toBe('unknown');
    expect(m.detectRtmpAudio(null, 'mp4a')).toBe('unknown');
    expect(m.detectRtmpAudio(undefined, 0)).toBe('unknown');
    expect(m.detectRtmpAudio(Buffer.alloc(5), undefined)).toBe('unknown'); // header terpotong
  });
});

describe('Transcoder — pemilihan argumen audio', () => {
  beforeEach(() => {
    spawned.length = 0;
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('RTMP dengan audio AAC → ffmpeg dijalankan dengan -c:a copy', () => {
    const t = new m.Transcoder('s-aac', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k', audio: () => 'aac' }, log);
    t.start();
    expect(spawned).toHaveLength(1);
    expect(audioOf(spawned[0]!)).toEqual(['-c:a', 'copy']);
    expect(spawned[0]).toContain('-c:v');
    expect(t.audioMode).toBe('copy');
    t.stop();
  });

  it('RTMP non-AAC → encode AAC', () => {
    const t = new m.Transcoder('s-mp3', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k', audio: () => 'other' }, log);
    t.start();
    expect(audioOf(spawned[0]!)).toEqual(m.audioArgs('other'));
    expect(t.audioMode).toBe('encode');
    t.stop();
  });

  it('header belum tiba → tunggu singkat; header AAC datang → copy', () => {
    let codec: 'aac' | 'unknown' = 'unknown';
    const t = new m.Transcoder('s-wait', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k', audio: () => codec }, log);
    t.start();
    expect(spawned).toHaveLength(0);
    vi.advanceTimersByTime(300);
    expect(spawned).toHaveLength(0);
    codec = 'aac';
    vi.advanceTimersByTime(200);
    expect(spawned).toHaveLength(1);
    expect(audioOf(spawned[0]!)).toEqual(['-c:a', 'copy']);
    t.stop();
  });

  it('header tidak pernah tiba (mis. tanpa audio) → encode setelah batas tunggu', () => {
    const t = new m.Transcoder('s-none', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k', audio: () => 'unknown' }, log);
    t.start();
    vi.advanceTimersByTime(m.AUDIO_PROBE_MS + 200);
    expect(spawned).toHaveLength(1);
    expect(audioOf(spawned[0]!)).toEqual(m.audioArgs('unknown'));
    t.stop();
  });

  it('stop() selama menunggu header → ffmpeg tidak pernah dijalankan', () => {
    const t = new m.Transcoder('s-stop', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k', audio: () => 'unknown' }, log);
    t.start();
    t.stop();
    vi.advanceTimersByTime(m.AUDIO_PROBE_MS * 2);
    expect(spawned).toHaveLength(0);
  });

  it('salin gagal cepat → restart berikutnya encode', async () => {
    const t = new m.Transcoder('s-fail', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k', audio: () => 'aac' }, log);
    t.start();
    expect(audioOf(spawned[0]!)).toEqual(['-c:a', 'copy']);
    // proses ffmpeg pertama keluar segera (galat muxer)
    const { spawn } = await import('node:child_process');
    const proc = (spawn as unknown as { mock: { results: { value: EventEmitter }[] } }).mock.results.at(-1)!.value;
    proc.emit('exit', 1, null);
    vi.advanceTimersByTime(1000); // backoff restart 1 dtk
    expect(spawned).toHaveLength(2);
    expect(audioOf(spawned[1]!)).toEqual(m.audioArgs('other'));
    expect(t.audioMode).toBe('encode');
    t.stop();
  });

  it('ingest browser (Opus) tetap encode AAC', () => {
    const t = new m.Transcoder('s-browser', { kind: 'browser' }, log);
    t.start();
    expect(audioOf(spawned[0]!)).toEqual(m.audioArgs('other'));
    t.stop();
  });

  it('RTMP tanpa probe (kompatibilitas) → encode', () => {
    const t = new m.Transcoder('s-legacy', { kind: 'rtmp', url: 'rtmp://127.0.0.1/live/k' }, log);
    t.start();
    expect(audioOf(spawned[0]!)).toEqual(m.audioArgs('other'));
    t.stop();
  });
});
