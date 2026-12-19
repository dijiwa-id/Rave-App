import { describe, expect, it } from 'vitest';
import { INTEGRATION_KINDS, INTEGRATION_PROVIDERS, validateIntegration } from './integrations.js';

const ok = { WA_PHONE_NUMBER_ID: '106540352242922', WA_OTP_TEMPLATE: 'rave_otp' };

describe('integrasi whatsapp', () => {
  it('terdaftar sebagai kind dengan provider log/meta/webhook', () => {
    expect(INTEGRATION_KINDS).toContain('whatsapp');
    expect(Object.keys(INTEGRATION_PROVIDERS.whatsapp)).toEqual(['log', 'meta', 'webhook']);
  });
  it('rahasia meta: access token, app secret, verify token bertipe secret (tak pernah ke browser)', () => {
    const secrets = INTEGRATION_PROVIDERS.whatsapp.meta!.fields.filter((f) => f.type === 'secret').map((f) => f.key);
    expect(secrets).toEqual(['WA_ACCESS_TOKEN', 'WA_APP_SECRET', 'WA_VERIFY_TOKEN']);
  });
  it('meta valid, field wajib kosong ditolak', () => {
    expect(validateIntegration('whatsapp', 'meta', ok, new Set(['WA_ACCESS_TOKEN']))).toEqual([]);
    const e = validateIntegration('whatsapp', 'meta', {}, new Set());
    expect(e.map((x) => x.path)).toEqual(expect.arrayContaining(['WA_PHONE_NUMBER_ID', 'WA_ACCESS_TOKEN']));
  });
  it('format ID, templat, dan bahasa divalidasi', () => {
    const t = new Set(['WA_ACCESS_TOKEN']);
    expect(validateIntegration('whatsapp', 'meta', { ...ok, WA_PHONE_NUMBER_ID: '+62 812' }, t)[0]?.path).toBe('WA_PHONE_NUMBER_ID');
    expect(validateIntegration('whatsapp', 'meta', { ...ok, WA_WABA_ID: 'abc' }, t)[0]?.path).toBe('WA_WABA_ID');
    expect(validateIntegration('whatsapp', 'meta', { ...ok, WA_OTP_TEMPLATE: 'Rave OTP' }, t)[0]?.path).toBe('WA_OTP_TEMPLATE');
    expect(validateIntegration('whatsapp', 'meta', { ...ok, WA_NOTIFY_TEMPLATE: 'x-y' }, t)[0]?.path).toBe('WA_NOTIFY_TEMPLATE');
    expect(validateIntegration('whatsapp', 'meta', { ...ok, WA_TEMPLATE_LANG_EN: 'English' }, t)[0]?.path).toBe('WA_TEMPLATE_LANG_EN');
    expect(validateIntegration('whatsapp', 'meta', { ...ok, WA_TEMPLATE_LANG_EN: 'en_US' }, t)).toEqual([]);
  });
  it('webhook BSP butuh URL https (atau localhost)', () => {
    expect(validateIntegration('whatsapp', 'webhook', {}, new Set()).map((x) => x.path)).toEqual(['WHATSAPP_WEBHOOK_URL', 'WHATSAPP_WEBHOOK_SECRET']);
    expect(validateIntegration('whatsapp', 'webhook', { WHATSAPP_WEBHOOK_URL: 'http://bsp.example/x' }, new Set())[0]?.path).toBe('WHATSAPP_WEBHOOK_URL');
    expect(validateIntegration('whatsapp', 'webhook', { WHATSAPP_WEBHOOK_URL: 'https://bsp.example/x' }, new Set(['WHATSAPP_WEBHOOK_SECRET']))).toEqual([]);
    expect(validateIntegration('whatsapp', 'webhook', { WHATSAPP_WEBHOOK_URL: 'https://bsp.example/x' }, new Set()).map((x) => x.path)).toEqual(['WHATSAPP_WEBHOOK_SECRET']);
    expect(validateIntegration('email', 'webhook', { EMAIL_FROM: 'a <a@b.id>', EMAIL_WEBHOOK_URL: 'https://r.id/x' }, new Set()).map((x) => x.path)).toEqual(['MESSAGING_WEBHOOK_SECRET']);
  });
  it('field provider lain ditolak', () => {
    expect(validateIntegration('whatsapp', 'webhook', { WHATSAPP_WEBHOOK_URL: 'https://b.id/x', WA_PHONE_NUMBER_ID: '1' }, new Set())[0]?.message).toContain('tidak dikenal');
  });
});
