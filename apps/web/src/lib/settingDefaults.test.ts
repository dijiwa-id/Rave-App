import { SETTINGS_BY_KEY } from '@rave/domain/settings';
import { describe, expect, it } from 'vitest';
import { PUBLIC_SETTING_DEFAULTS } from './settingDefaults';

describe('PUBLIC_SETTING_DEFAULTS', () => {
  it('sama persis dengan default registri @rave/domain/settings', () => {
    for (const [key, value] of Object.entries(PUBLIC_SETTING_DEFAULTS)) {
      expect(SETTINGS_BY_KEY[key], `kunci ${key} tidak ada di registri`).toBeDefined();
      expect(value, key).toEqual(SETTINGS_BY_KEY[key]!.default);
    }
  });
});
