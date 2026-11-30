import { describe, expect, it } from 'vitest';
import { DEFAULT_RIDER, isRiderEmpty, normalizeRider, riderForEditor, toStringList } from './rider';

describe('rider EPK (normalisasi)', () => {
  it('string di posisi array → satu elemen; non-array → []', () => {
    const r = normalizeRider({ backline: 'Drum kit 5 pcs', input_list: 'Kick', stage: { riser: '2x2 m', min_width_m: 6 }, pa_system: { foh_console: 'Yamaha CL5' } });
    expect(r.backline).toEqual([{ item: 'Drum kit 5 pcs', spec: '', substitutable: false }]);
    expect(r.input_list).toEqual([{ ch: 1, source: 'Kick', mic: '' }]);
    expect(r.stage?.riser).toEqual(['2x2 m']);
    expect(r.pa_system?.foh_console).toEqual(['Yamaha CL5']);
    expect(normalizeRider({ backline: 42, input_list: { a: 1 } })).toEqual({ backline: [], input_list: [] });
    expect(toStringList('  ')).toEqual([]);
  });

  it('rider bukan objek (null, string, array) → kosong, tidak melempar', () => {
    for (const raw of [null, undefined, 'bawa sendiri', ['x'], 5]) {
      const r = normalizeRider(raw);
      expect(r.backline).toEqual([]);
      expect(isRiderEmpty(r)).toBe(true);
    }
    expect(normalizeRider('{"soundcheck_minutes":30}').soundcheck_minutes).toBe(30);
  });

  it('elemen campuran dibersihkan & angka dikoersi', () => {
    const r = normalizeRider({
      backline: ['Bass amp', { item: 'Guitar', spec: 'Fender', substitutable: true }, null, 3],
      input_list: [{ ch: '2', source: 'Snare', mic: 'SM57' }, { source: 'Vox' }],
      personnel: { performers: '5', crew: 'x' },
      soundcheck_minutes: 0,
    });
    expect(r.backline.map((b) => b.item)).toEqual(['Bass amp', 'Guitar']);
    expect(r.backline[1]!.substitutable).toBe(true);
    expect(r.input_list).toEqual([{ ch: 2, source: 'Snare', mic: 'SM57' }, { ch: 2, source: 'Vox', mic: '' }]);
    expect(r.personnel).toEqual({ performers: 5, crew: 0, total_travel: 0 });
    expect(r.soundcheck_minutes).toBeUndefined();
    expect(isRiderEmpty(r)).toBe(false);
  });

  it('editor: blok yang hilang diisi bawaan, nilai yang ada dipertahankan', () => {
    const r = riderForEditor({ backline: 'Drum kit', monitors: { wedges: 2 } });
    expect(r.personnel).toEqual(DEFAULT_RIDER.personnel);
    expect(r.monitors).toEqual({ wedges: 2, iem_channels: 0 });
    expect(r.backline).toHaveLength(1);
    expect(riderForEditor(r)).toEqual(r); // idempoten
    expect(riderForEditor({ sound: 'PA 10.000 W', backline: 'Drum' })).toMatchObject({ sound: 'PA 10.000 W' }); // kunci lain tidak hilang
    r.pa_system.foh_console.push('X');
    expect(DEFAULT_RIDER.pa_system.foh_console).toHaveLength(2); // bawaan tidak termutasi
  });
});
