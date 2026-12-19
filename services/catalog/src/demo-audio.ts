import { DEMO_AUDIO_COUNT } from '@rave/domain';

/**
 * Audio demo lokal untuk data seed: nada sinus WAV (PCM 16-bit mono 8 kHz, 12 dtk ≈ 188 KB) yang dihasilkan deterministik
 * dari nomor nada — menggantikan MP3 pihak ketiga (soundhelix.com) sehingga dev/e2e tidak butuh internet.
 * URL: /v1/catalog/demo-audio/rave-demo-<1..16>.wav. Buffer dicache di memori per nada (maks. 16 × 188 KB, dibuat saat diminta).
 */
export const DEMO_AUDIO_RE = /^rave-demo-(\d{1,2})\.wav$/;
const RATE = 8000;
const SECONDS = 12;
const cache = new Map<number, Buffer>();

/** Nada ke-n (1..16): tangga nada mayor pentatonik dari A3, dengan fade-in/out agar tak berderak. */
export function demoAudioBuffer(n: number): Buffer | null {
  if (!Number.isInteger(n) || n < 1 || n > DEMO_AUDIO_COUNT) return null;
  const hit = cache.get(n);
  if (hit) return hit;
  const samples = RATE * SECONDS;
  const buf = Buffer.alloc(44 + samples * 2);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + samples * 2, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(RATE, 24);
  buf.writeUInt32LE(RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(samples * 2, 40);
  const steps = [0, 2, 4, 7, 9];
  const hz = 220 * 2 ** ((steps[(n - 1) % 5]! + 12 * Math.floor((n - 1) / 5)) / 12);
  const fade = RATE / 20;
  for (let i = 0; i < samples; i++) {
    const env = Math.min(1, i / fade, (samples - i) / fade);
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * hz * i) / RATE) * 0.3 * 32767 * env), 44 + i * 2);
  }
  cache.set(n, buf);
  return buf;
}
