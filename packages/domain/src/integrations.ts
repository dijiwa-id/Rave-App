/**
 * Registri integrasi pihak ketiga yang diatur Super Admin (Platform → Integrasi).
 * Satu sumber untuk validasi server (service platform) dan form dasbor (web). Kunci field = nama env yang sama
 * (EMAIL_FROM, RESEND_API_KEY, MIDTRANS_SERVER_KEY, …) sehingga konfigurasi dasbor dan env saling menggantikan.
 */

export type IntegrationKind = 'email' | 'whatsapp' | 'payment' | 'social' | 'storage';
export const INTEGRATION_KINDS: IntegrationKind[] = ['email', 'whatsapp', 'payment', 'social', 'storage'];

export interface IntegrationField {
  key: string;
  label: string;
  /** secret = disimpan terenkripsi, tidak pernah dikirim balik ke browser (hanya ••••1234). */
  type: 'text' | 'email' | 'url' | 'secret' | 'select';
  required?: boolean;
  options?: { value: string; label: string }[];
  placeholder?: string;
  hint?: string;
  default?: string;
}

export interface IntegrationProviderDef {
  label: string;
  description: string;
  /** Tautan dokumentasi/dasbor vendor untuk mendapatkan kunci. */
  docs?: string;
  fields: IntegrationField[];
  /** Provider "kosong" (log/sandbox) — tidak mengirim/memindahkan uang sungguhan. */
  inert?: boolean;
}

const FROM: IntegrationField = {
  key: 'EMAIL_FROM',
  label: 'Alamat pengirim',
  type: 'text',
  required: true,
  placeholder: 'RAVE <no-reply@rave.id>',
  hint: 'Domain pengirim harus sudah diverifikasi di provider (SPF & DKIM) agar tidak masuk spam.',
};

export const INTEGRATION_PROVIDERS: Record<IntegrationKind, Record<string, IntegrationProviderDef>> = {
  email: {
    log: { label: 'Log (tidak mengirim)', description: 'Email hanya dicatat di log server. Di produksi tidak ada yang bisa login.', fields: [], inert: true },
    resend: {
      label: 'Resend',
      description: 'API email transaksional sederhana; cocok untuk OTP & notifikasi.',
      docs: 'https://resend.com/api-keys',
      fields: [FROM, { key: 'RESEND_API_KEY', label: 'API key', type: 'secret', required: true, placeholder: 're_…' }],
    },
    mailgun: {
      label: 'Mailgun',
      description: 'Pengiriman email bervolume besar dengan domain khusus.',
      docs: 'https://app.mailgun.com/settings/api_security',
      fields: [
        FROM,
        { key: 'MAILGUN_DOMAIN', label: 'Domain pengirim', type: 'text', required: true, placeholder: 'mg.rave.id' },
        { key: 'MAILGUN_API_KEY', label: 'API key', type: 'secret', required: true },
        {
          key: 'MAILGUN_BASE_URL',
          label: 'Region',
          type: 'select',
          default: 'https://api.mailgun.net',
          options: [
            { value: 'https://api.mailgun.net', label: 'US (api.mailgun.net)' },
            { value: 'https://api.eu.mailgun.net', label: 'EU (api.eu.mailgun.net)' },
          ],
        },
      ],
    },
    postmark: {
      label: 'Postmark',
      description: 'Email transaksional dengan tingkat terkirim tinggi.',
      docs: 'https://account.postmarkapp.com/servers',
      fields: [FROM, { key: 'POSTMARK_SERVER_TOKEN', label: 'Server token', type: 'secret', required: true }],
    },
    webhook: {
      label: 'Webhook (relay sendiri)',
      description: 'RAVE mengirim JSON bertanda tangan HMAC ke relay Anda (mis. SES/SMTP gateway internal).',
      fields: [
        FROM,
        { key: 'EMAIL_WEBHOOK_URL', label: 'URL relay', type: 'url', required: true, placeholder: 'https://relay.example.id/send' },
        { key: 'MESSAGING_WEBHOOK_SECRET', label: 'Secret HMAC', type: 'secret', required: true, hint: 'Header x-rave-signature = HMAC-SHA256(secret, "<x-rave-timestamp>.<body>"). Wajib diisi (tidak ada nilai bawaan). Host relay tidak boleh alamat internal di produksi.' },
      ],
    },
  },
  whatsapp: {
    log: { label: 'Log (tidak mengirim)', description: 'Pesan WhatsApp hanya dicatat di log server (tanpa isi kode). Hanya untuk development.', fields: [], inert: true },
    meta: {
      label: 'Meta WhatsApp Cloud API',
      description: 'API resmi Meta (tanpa BSP). OTP lewat templat autentikasi yang disetujui; status terkirim/dibaca diterima lewat webhook.',
      docs: 'https://developers.facebook.com/docs/whatsapp/cloud-api/get-started',
      fields: [
        { key: 'WA_PHONE_NUMBER_ID', label: 'Phone Number ID', type: 'text', required: true, placeholder: '106540352242922', hint: 'Meta Business → WhatsApp Manager → API Setup. Bukan nomor telepon, melainkan ID numerik nomor pengirim.' },
        { key: 'WA_WABA_ID', label: 'WhatsApp Business Account ID (WABA)', type: 'text', placeholder: '102290129340398', hint: 'Dipakai uji koneksi untuk memeriksa status templat. Boleh kosong, tetapi templat tidak dapat diperiksa.' },
        { key: 'WA_ACCESS_TOKEN', label: 'Access token', type: 'secret', required: true, placeholder: 'EAAG…', hint: 'Token System User permanen (izin whatsapp_business_messaging & whatsapp_business_management). Jangan pakai token uji 24 jam.' },
        { key: 'WA_OTP_TEMPLATE', label: 'Nama templat OTP', type: 'text', default: 'rave_otp', placeholder: 'rave_otp', hint: 'Templat kategori Authentication yang berstatus APPROVED (huruf kecil, angka, garis bawah).' },
        {
          key: 'WA_TEMPLATE_LANG',
          label: 'Bahasa templat (bawaan)',
          type: 'select',
          default: 'id',
          options: [
            { value: 'id', label: 'Indonesia (id)' },
            { value: 'en', label: 'English (en)' },
            { value: 'en_US', label: 'English US (en_US)' },
          ],
        },
        { key: 'WA_TEMPLATE_LANG_EN', label: 'Kode bahasa untuk pengguna berbahasa Inggris', type: 'text', placeholder: 'en', hint: 'Opsional. Bila diisi, pengguna ber-locale Inggris menerima templat berbahasa ini (templat dengan nama yang sama harus ada & disetujui).' },
        { key: 'WA_NOTIFY_TEMPLATE', label: 'Nama templat notifikasi', type: 'text', placeholder: 'rave_notifikasi', hint: 'Opsional. Templat Utility dengan 3 variabel teks: {{1}} judul, {{2}} isi, {{3}} tautan. Tanpa ini notifikasi dikirim sebagai pesan bebas, yang hanya diterima bila pengguna membalas dalam 24 jam terakhir.' },
        { key: 'WA_APP_SECRET', label: 'App secret', type: 'secret', hint: 'Meta App → Settings → Basic. Dipakai memverifikasi tanda tangan webhook (X-Hub-Signature-256). Tanpa ini status pengiriman ditolak.' },
        { key: 'WA_VERIFY_TOKEN', label: 'Verify token webhook', type: 'secret', hint: 'Teks rahasia pilihanmu sendiri; isi sama persis di Meta → WhatsApp → Configuration → Webhook → Verify token.' },
      ],
    },
    webhook: {
      label: 'Webhook (BSP / relay sendiri)',
      description: 'RAVE mengirim JSON bertanda tangan HMAC ke gateway BSP/relay Anda, yang meneruskannya ke WhatsApp.',
      fields: [
        { key: 'WHATSAPP_WEBHOOK_URL', label: 'URL relay', type: 'url', required: true, placeholder: 'https://bsp.example.id/wa/send' },
        { key: 'WHATSAPP_WEBHOOK_SECRET', label: 'Secret HMAC', type: 'secret', required: true, hint: 'Header x-rave-signature = HMAC-SHA256(secret, "<x-rave-timestamp>.<body>"). Wajib diisi (tidak ada nilai bawaan). Host relay tidak boleh alamat internal di produksi.' },
      ],
    },
  },
  social: {
    off: { label: 'Nonaktif', description: 'Hanya login OTP email. Tombol Google/Facebook/Apple disembunyikan.', fields: [], inert: true },
    oauth: {
      label: 'OAuth / OpenID Connect',
      description:
        'Isi kredensial provider yang ingin diaktifkan — provider dengan field lengkap langsung tampil di halaman Masuk. Daftarkan Redirect URI di bawah pada konsol masing-masing provider.',
      docs: 'https://console.cloud.google.com/apis/credentials',
      fields: [
        { key: 'GOOGLE_CLIENT_ID', label: 'Google · Client ID', type: 'text', placeholder: '1234…apps.googleusercontent.com', hint: 'Google Cloud Console → APIs & Services → Credentials → OAuth client ID (Web application).' },
        { key: 'GOOGLE_CLIENT_SECRET', label: 'Google · Client secret', type: 'secret', placeholder: 'GOCSPX-…' },
        { key: 'FACEBOOK_APP_ID', label: 'Facebook · App ID', type: 'text', placeholder: '123456789012345', hint: 'developers.facebook.com → App → Facebook Login → Settings (Valid OAuth Redirect URIs).' },
        { key: 'FACEBOOK_APP_SECRET', label: 'Facebook · App secret', type: 'secret' },
        { key: 'APPLE_SERVICES_ID', label: 'Apple · Services ID', type: 'text', placeholder: 'id.rave.web', hint: 'Apple Developer → Identifiers → Services IDs (Sign in with Apple, Return URLs).' },
        { key: 'APPLE_TEAM_ID', label: 'Apple · Team ID', type: 'text', placeholder: 'ABCDE12345' },
        { key: 'APPLE_KEY_ID', label: 'Apple · Key ID', type: 'text', placeholder: 'XYZ987ABCD' },
        { key: 'APPLE_PRIVATE_KEY', label: 'Apple · Private key (.p8)', type: 'secret', hint: 'Tempel isi berkas AuthKey_….p8 (boleh satu baris; baris BEGIN/END PRIVATE KEY ikut).' },
      ],
    },
  },
  storage: {
    local: { label: 'Disk server (bawaan)', description: 'Berkas disimpan di volume server (UPLOAD_DIR / INVOICE_DIR). Tanpa bucket.', fields: [], inert: true },
    s3: {
      label: 'S3-compatible (R2, AWS S3, MinIO, Dahono, dll.)',
      description:
        'Bucket object storage berprotokol S3 (SigV4). Netral vendor: cukup endpoint + kunci. Bucket harus privat. Perubahan baru berlaku setelah catalog & finance di-restart; berkas lama TIDAK dipindah otomatis (ikuti daftar langkah migrasi).',
      fields: [
        { key: 'S3_ENDPOINT', label: 'Endpoint', type: 'url', required: true, placeholder: 'https://s3.example.id', hint: 'Alamat API S3 vendor (bukan alamat konsol). Produksi wajib https dan host publik.' },
        { key: 'S3_BUCKET', label: 'Bucket', type: 'text', required: true, placeholder: 'rave-media', hint: 'Bucket PRIVAT. Huruf kecil, angka, titik, strip (3-63 karakter).' },
        { key: 'S3_REGION', label: 'Region', type: 'text', default: 'auto', placeholder: 'auto', hint: 'R2/Dahono: auto; AWS: region sebenarnya (mis. ap-southeast-3). Ikut ditandatangani — harus cocok dengan vendor.' },
        { key: 'S3_ACCESS_KEY_ID', label: 'Access key ID', type: 'text', required: true, hint: 'Kunci khusus aplikasi: hanya Get/Put/Delete/Head pada bucket ini.' },
        { key: 'S3_SECRET_ACCESS_KEY', label: 'Secret access key', type: 'secret', required: true },
        { key: 'S3_PUBLIC_ENDPOINT', label: 'Endpoint publik (opsional)', type: 'url', placeholder: 'https://s3.example.id', hint: 'Hanya bila alamat yang dijangkau peramban (untuk unggah langsung) berbeda dari endpoint server.' },
        {
          key: 'S3_PATH_STYLE',
          label: 'Gaya alamat',
          type: 'select',
          default: '1',
          options: [
            { value: '1', label: 'Path-style (host/bucket/objek) — bawaan, wajib untuk MinIO' },
            { value: '0', label: 'Virtual-hosted (bucket.host/objek)' },
          ],
          hint: 'Bila uji gagal dengan SignatureDoesNotMatch/NoSuchBucket, coba gaya satunya.',
        },
        { key: 'S3_PRESIGN_TTL_S', label: 'Umur URL unggah (detik)', type: 'text', default: '900', placeholder: '900', hint: '60-3600.' },
      ],
    },
  },
  payment: {
    sandbox: { label: 'Sandbox (simulasi)', description: 'Tidak ada uang yang berpindah. Simulasi bayar hanya tersedia di development.', fields: [], inert: true },
    midtrans: {
      label: 'Midtrans',
      description: 'Snap (VA, QRIS, e-wallet, kartu). Refund otomatis untuk kartu, GoPay, ShopeePay & QRIS; VA diselesaikan manual oleh Finance.',
      docs: 'https://dashboard.midtrans.com/settings/access-keys',
      fields: [
        {
          key: 'MIDTRANS_MODE',
          label: 'Mode',
          type: 'select',
          required: true,
          default: 'sandbox',
          options: [
            { value: 'sandbox', label: 'Sandbox (uji, tanpa uang nyata)' },
            { value: 'production', label: 'Produksi (uang nyata)' },
          ],
        },
        { key: 'MIDTRANS_MERCHANT_ID', label: 'Merchant ID', type: 'text', placeholder: 'G123456789' },
        { key: 'MIDTRANS_CLIENT_KEY', label: 'Client key', type: 'text', placeholder: 'SB-Mid-client-… / Mid-client-…' },
        { key: 'MIDTRANS_SERVER_KEY', label: 'Server key', type: 'secret', required: true, placeholder: 'SB-Mid-server-… / Mid-server-…', hint: 'Dipakai untuk membuat transaksi, memverifikasi notifikasi, dan refund. Jangan bagikan.' },
      ],
    },
  },
};

export const INTEGRATION_LABEL: Record<IntegrationKind, string> = { email: 'Email (OTP & notifikasi)', whatsapp: 'WhatsApp (OTP & notifikasi)', payment: 'Payment gateway', social: 'Login sosial (Google, Facebook, Apple)', storage: 'Penyimpanan berkas (S3 bucket)' };

/** Provider login sosial & field kredensial wajibnya (provider aktif bila semua field ini terisi). */
export type SocialProvider = 'google' | 'facebook' | 'apple';
export const SOCIAL_PROVIDERS: SocialProvider[] = ['google', 'facebook', 'apple'];
export const SOCIAL_FIELDS: Record<SocialProvider, string[]> = {
  google: ['GOOGLE_CLIENT_ID', 'GOOGLE_CLIENT_SECRET'],
  facebook: ['FACEBOOK_APP_ID', 'FACEBOOK_APP_SECRET'],
  apple: ['APPLE_SERVICES_ID', 'APPLE_TEAM_ID', 'APPLE_KEY_ID', 'APPLE_PRIVATE_KEY'],
};
/** Provider yang kredensialnya lengkap, dari pembaca nilai (dasbor atau env). */
export function enabledSocialProviders(get: (key: string) => string | undefined): SocialProvider[] {
  return SOCIAL_PROVIDERS.filter((p) => SOCIAL_FIELDS[p].every((k) => !!get(k)?.trim()));
}

/**
 * Validasi konfigurasi. `config` = nilai non-rahasia; `secretKeys` = kunci rahasia yang akan tersimpan setelah
 * perubahan (lama yang dipertahankan + baru). Mengembalikan daftar galat (kosong = valid).
 */
export function validateIntegration(kind: IntegrationKind, provider: string, config: Record<string, string>, secretKeys: Set<string>): { path: string; message: string }[] {
  const def = INTEGRATION_PROVIDERS[kind]?.[provider];
  if (!def) return [{ path: 'provider', message: `Provider tidak dikenal: ${provider}` }];
  const errors: { path: string; message: string }[] = [];
  const known = new Set(def.fields.map((f) => f.key));
  for (const k of Object.keys(config)) if (!known.has(k)) errors.push({ path: k, message: 'Field tidak dikenal untuk provider ini' });
  for (const f of def.fields) {
    const v = f.type === 'secret' ? undefined : config[f.key]?.trim();
    if (f.required && (f.type === 'secret' ? !secretKeys.has(f.key) : !v)) {
      errors.push({ path: f.key, message: `${f.label} wajib diisi` });
      continue;
    }
    if (!v) continue;
    if (v.length > 500) errors.push({ path: f.key, message: 'Terlalu panjang' });
    // https wajib; http hanya untuk relay di host yang sama (loopback).
    if (f.type === 'url' && !/^https:\/\/\S+$/i.test(v) && !/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/\S*)?$/i.test(v)) errors.push({ path: f.key, message: 'Harus URL https:// (http hanya untuk localhost)' });
    if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) errors.push({ path: f.key, message: 'Email tidak valid' });
    if (f.type === 'select' && f.options && !f.options.some((o) => o.value === v)) errors.push({ path: f.key, message: 'Pilihan tidak valid' });
  }
  if (kind === 'social' && provider === 'oauth') {
    const has = (k: string) => !!config[k]?.trim() || secretKeys.has(k);
    const complete = enabledSocialProviders((k) => (has(k) ? 'x' : undefined));
    if (!complete.length) errors.push({ path: 'GOOGLE_CLIENT_ID', message: 'Lengkapi kredensial minimal satu provider (Google, Facebook, atau Apple)' });
    for (const p of SOCIAL_PROVIDERS) {
      const f = SOCIAL_FIELDS[p];
      const n = f.filter(has).length;
      if (n > 0 && n < f.length) for (const k of f.filter((k) => !has(k))) errors.push({ path: k, message: 'Wajib diisi agar provider ini aktif' });
    }
  }
  if (kind === 'whatsapp' && provider === 'meta') {
    if (config.WA_PHONE_NUMBER_ID && !/^\d{5,25}$/.test(config.WA_PHONE_NUMBER_ID)) errors.push({ path: 'WA_PHONE_NUMBER_ID', message: 'Phone Number ID hanya berisi angka' });
    if (config.WA_WABA_ID && !/^\d{5,25}$/.test(config.WA_WABA_ID)) errors.push({ path: 'WA_WABA_ID', message: 'WABA ID hanya berisi angka' });
    for (const k of ['WA_OTP_TEMPLATE', 'WA_NOTIFY_TEMPLATE'])
      if (config[k] && !/^[a-z0-9_]{1,512}$/.test(config[k]!)) errors.push({ path: k, message: 'Nama templat: huruf kecil, angka, dan garis bawah saja' });
    if (config.WA_TEMPLATE_LANG_EN && !/^[a-z]{2,3}(_[A-Z]{2})?$/.test(config.WA_TEMPLATE_LANG_EN)) errors.push({ path: 'WA_TEMPLATE_LANG_EN', message: 'Kode bahasa Meta, mis. en atau en_US' });
  }
  if (kind === 'storage' && provider === 's3') {
    if (config.S3_BUCKET && !/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.S3_BUCKET)) errors.push({ path: 'S3_BUCKET', message: 'Nama bucket tidak valid (3-63 karakter: huruf kecil, angka, titik, strip)' });
    if (config.S3_REGION && !/^[A-Za-z0-9-]{2,40}$/.test(config.S3_REGION)) errors.push({ path: 'S3_REGION', message: 'Region tidak valid (mis. auto, ap-southeast-3)' });
    if (config.S3_ACCESS_KEY_ID && !/^[\x21-\x7e]{3,128}$/.test(config.S3_ACCESS_KEY_ID)) errors.push({ path: 'S3_ACCESS_KEY_ID', message: 'Access key ID tidak valid' });
    if (config.S3_PRESIGN_TTL_S) {
      const n = Number(config.S3_PRESIGN_TTL_S);
      if (!/^\d+$/.test(config.S3_PRESIGN_TTL_S) || n < 60 || n > 3600) errors.push({ path: 'S3_PRESIGN_TTL_S', message: 'Umur URL unggah harus 60-3600 detik' });
    }
    for (const k of ['S3_ENDPOINT', 'S3_PUBLIC_ENDPOINT'])
      if (config[k] && /^https?:\/\/[^/]*@/i.test(config[k]!)) errors.push({ path: k, message: 'URL tidak boleh memuat user:password' });
  }
  if (kind === 'email' && config.EMAIL_FROM && !/[^\s@<]+@[^\s@>]+\.[^\s@>]+/.test(config.EMAIL_FROM)) errors.push({ path: 'EMAIL_FROM', message: 'Alamat pengirim harus memuat email, mis. RAVE <no-reply@rave.id>' });
  return errors;
}
