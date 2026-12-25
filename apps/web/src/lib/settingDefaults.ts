/**
 * Default pengaturan publik yang dibaca rute fan/publik (harga, komisi, unduhan offline). Salinan kecil dari registri
 * `@rave/domain/settings` supaya registri penuh (±22 KB gz, hanya dipakai admin) tidak ikut terunduh di landing/Premium/Pengaturan.
 * Dijaga `settingDefaults.test.ts`: tiap nilai HARUS sama dengan default registri.
 */
export const PUBLIC_SETTING_DEFAULTS = {
  'commission.artist_commission_pct': 7,
  'commission.promotor_service_fee_pct': 4,
  'download.enabled': false,
  'download.license_ttl_days': 30,
  'download.max_tracks_per_device': 500,
  'download.tiers': ['INDIVIDUAL', 'STUDENT', 'DUO'],
  'subscription.download_devices': 5,
  'subscription.enabled': false,
  'subscription.price_duo_idr': 64900,
  'subscription.price_individual_idr': 49900,
  'subscription.price_student_idr': 24900,
  'subscription.pro_artist_commission_pct': 5,
  'subscription.pro_price_label_idr': 999000,
  'subscription.pro_price_pro_idr': 399000,
  'subscription.pro_price_starter_idr': 149000,
  'subscription.pro_promotor_service_fee_pct': 3,
  'subscription.student_verify_months': 12,
  'subscription.trial_days': 30,
} as const;

export type PublicSettingKey = keyof typeof PUBLIC_SETTING_DEFAULTS;
