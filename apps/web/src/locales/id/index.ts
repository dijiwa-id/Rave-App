import type common from './common';
import type publicNs from './public';
import type company from './company';
import type fan from './fan';
import type live from './live';
import type b2b from './b2b';
import type admin from './admin';
import type cms from './cms';
import type premium from './premium';
import type insights from './insights';

/**
 * Bentuk kamus (hanya tipe). Kamus ID & EN dimuat per namespace secara lazy oleh `lib/i18n.ts`;
 * berkas ini tidak menarik kamus apa pun ke bundle.
 */
export type Dict = {
  common: typeof common;
  public: typeof publicNs;
  company: typeof company;
  fan: typeof fan;
  live: typeof live;
  b2b: typeof b2b;
  admin: typeof admin;
  cms: typeof cms;
  premium: typeof premium;
  insights: typeof insights;
};
