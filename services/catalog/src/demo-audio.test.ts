import { describe, expect, it } from 'vitest';
import { DEMO_AUDIO_COUNT, demoAudio } from '@rave/domain';
import { DEMO_AUDIO_RE, demoAudioBuffer } from './demo-audio.js';
import { wavInfo } from './storage.js';

describe('audio demo lokal', () => {
  it('WAV valid, deterministik, kecil, tiap nada berbeda', () => {
    const a = demoAudioBuffer(1)!;
    expect(wavInfo(a)).toMatchObject({ sampleRate: 8000, bitDepth: 16 });
    expect(a.length).toBeLessThan(256 * 1024);
    expect(demoAudioBuffer(1)!.equals(a)).toBe(true);
    expect(demoAudioBuffer(2)!.equals(a)).toBe(false);
  });
  it('nomor di luar 1..16 / bukan bilangan bulat → null', () => {
    for (const n of [0, 17, -1, 1.5, NaN]) expect(demoAudioBuffer(n)).toBeNull();
  });
  it('URL seed cocok dengan pola rute & selalu dalam rentang', () => {
    for (let n = 1; n <= 40; n++) {
      const f = demoAudio(n).split('/').pop()!;
      const m = DEMO_AUDIO_RE.exec(f);
      expect(m).not.toBeNull();
      expect(demoAudioBuffer(Number(m![1]))).not.toBeNull();
    }
    expect(demoAudio(DEMO_AUDIO_COUNT + 1)).toBe(demoAudio(1));
  });
});
