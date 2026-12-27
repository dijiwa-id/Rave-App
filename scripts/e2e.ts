// Smoke test end-to-end lewat API Gateway dengan token asli (login OTP).
// Prasyarat: `npm run seed` lalu `npm run dev:services`. Jalankan: `npx tsx scripts/e2e.ts`
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { createRequire } from 'node:module';
import { deflateSync } from 'node:zlib';
import { rotatingCode, SEED, seedId } from '@rave/domain';
import { saweriaSignatureOf } from '@rave/domain/saweria';

const BASE = process.env.GATEWAY ?? 'http://127.0.0.1:8080';
let passed = 0;
let failed = 0;

async function call(token: string | null, method: string, path: string, body?: unknown, idem = false) {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(idem ? { 'idempotency-key': crypto.randomUUID() } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, data, headers: res.headers };
}

/** Unduh PDF berotorisasi: status, content-type, Content-Disposition, cache-control & tanda tangan berkas `%PDF-`. */
async function pdfGet(token: string | null, path: string, lang?: 'id' | 'en') {
  const res = await fetch(BASE + path, { headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(lang ? { 'accept-language': lang } : {}) } });
  const buf = Buffer.from(await res.arrayBuffer());
  return { status: res.status, type: res.headers.get('content-type') ?? '', disp: res.headers.get('content-disposition') ?? '', cache: res.headers.get('cache-control') ?? '', isPdf: buf.subarray(0, 5).toString('latin1') === '%PDF-', size: buf.length };
}

function check(name: string, cond: boolean, info?: unknown) {
  if (cond) {
    passed++;
    console.log(`  \x1b[32m✓\x1b[0m ${name}`);
  } else {
    failed++;
    console.log(`  \x1b[31m✗ ${name}\x1b[0m`, info === undefined ? '' : JSON.stringify(info).slice(0, 400));
  }
}

/** Endpoint OTP dibatasi per IP di gateway (security.rate_limit_otp_per_minute); e2e login banyak akun dari satu IP → tunggu jendela berikutnya. */
async function callOtpClass(method: string, path: string, body: unknown) {
  // Tunggu sesuai Retry-After gateway (detik) bila ada; cadangan: angka di pesan, lalu 30 dtk. Batas 6 percobaan agar tidak menggantung.
  for (let attempt = 0; ; attempt++) {
    const r = await call(null, method, path, body);
    if (r.status !== 429 || attempt >= 5) return r;
    const hdr = Number(r.headers.get('retry-after'));
    const wait = (Number.isFinite(hdr) && hdr > 0 ? hdr : Number(/(\d+) detik/.exec(r.data?.detail ?? '')?.[1] ?? 30)) + 1;
    console.log(`  … rate limit OTP gateway, menunggu ${wait} dtk`);
    await new Promise((res) => setTimeout(res, Math.min(wait, 70) * 1000));
  }
}

async function login(email: string) {
  let otp = await callOtpClass('POST', '/v1/auth/otp', { channel: 'email', destination: email });
  // Pengirim email sementara tidak tersedia (mis. cache konfigurasi integrasi ±15 dtk setelah diganti) → 503; coba lagi.
  for (let i = 0; i < 6 && (otp.status === 502 || otp.status === 503); i++) {
    await new Promise((r) => setTimeout(r, 5000));
    otp = await callOtpClass('POST', '/v1/auth/otp', { channel: 'email', destination: email });
  }
  const tok = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'otp', destination: email, code: otp.data?.dev_code });
  if (tok.status !== 200) throw new Error(`login ${email} gagal: ${JSON.stringify(tok.data)}`);
  return tok.data as { access_token: string; refresh_token: string; user: any };
}

/** PNG persegi minimal (RGBA solid) untuk uji unggah branding. */
function pngSquare(n: number): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, i) => {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (b: Buffer) => {
    let c = 0xffffffff;
    for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const c = Buffer.alloc(4);
    c.writeUInt32BE(crc(td));
    return Buffer.concat([len, td, c]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(n, 0);
  ihdr.writeUInt32BE(n, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((n * 4 + 1) * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) raw.writeUInt32BE(0x1ed760ff, y * (n * 4 + 1) + 1 + x * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20000, every = 500): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) {
    await wait(every);
    v = await fn();
  }
  return v;
}

/**
 * Tunggu sampai gateway BENAR-BENAR tidak lagi memblokir tulis (mode pemeliharaan sudah dicabut di salinan pengaturannya).
 * Reset di platform baru merambat ke gateway lewat NOTIFY + fetch; tanpa menunggu, langkah berikutnya bisa kena 503 palsu.
 * Probe tanpa token ke endpoint yang butuh login: 503 = masih pemeliharaan, selain itu (401) = gateway sudah meneruskan.
 */
async function waitGatewayWritable() {
  const r = await until(() => call(null, 'POST', '/v1/library/playlists', {}), (x) => x.status !== 503, 30_000, 250);
  if (r.status === 503) console.log('  ! gateway masih pemeliharaan 30 dtk setelah reset');
}

console.log('\n▶ Status & auth');
const st = await call(null, 'GET', '/v1/status');
check('semua service sehat', st.data?.ok === true, st.data);
const fan = await login(SEED.emails.fan);
const manager = await login(SEED.emails.manager);
const promotor = await login(SEED.emails.promotor);
const admin = await login(SEED.emails.admin);
check('login OTP 4 akun demo', !!fan.access_token && !!manager.access_token && !!promotor.access_token && !!admin.access_token);
{
  // JWT (#39 tahap 1): JWKS publik hanya berisi kunci publik; alg token mengikuti JWT_SIGN_ALG (default HS256) dan diterima semua service.
  const jw = await call(null, 'GET', '/.well-known/jwks.json');
  const jwBlob = JSON.stringify(jw.data);
  check('JWKS publik: 200, cache publik, hanya kunci publik RS256', jw.status === 200 && /public/.test(jw.headers.get('cache-control') ?? '') && Array.isArray(jw.data?.keys) && jw.data.keys.every((k: any) => k.kty === 'RSA' && k.alg === 'RS256' && k.kid && k.n && k.e && !k.d && !k.p && !k.q), [jw.status, jwBlob.slice(0, 120)]);
  const wantAlg = process.env.JWT_SIGN_ALG?.toUpperCase() === 'RS256' ? 'RS256' : 'HS256';
  const hdr = JSON.parse(Buffer.from(String(fan.access_token).split('.')[0], 'base64url').toString());
  check(`token akses ${wantAlg} (sesuai JWT_SIGN_ALG)${wantAlg === 'RS256' ? ' dengan kid yang ada di JWKS' : ''}`, hdr.alg === wantAlg && (wantAlg === 'HS256' || jw.data?.keys?.some((k: any) => k.kid === hdr.kid)), hdr);
  const none = `${Buffer.from('{"alg":"none"}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: SEED.users.superadmin, roles: ['superadmin'], iss: 'rave-iam', aud: 'rave', exp: Math.floor(Date.now() / 1000) + 600 })).toString('base64url')}.`;
  const noneR = await call(none, 'GET', '/v1/me');
  check('token alg=none ditolak (401)', noneR.status === 401, noneR.status);
}
check('manajer mendapat akses artis Senja', manager.user.orgs.some((o: any) => o.artist_id === SEED.artists[0].id), manager.user.orgs);
check('promotor KYC terverifikasi', promotor.user.kyc_status === 'VERIFIED', promotor.user.kyc_status);
// Tema aplikasi dengar tersimpan di akun (web/desktop/mobile ikut); null = default platform appearance.player_theme.
{
  const t1 = await call(fan.access_token, 'PATCH', '/v1/me', { theme: 'light' });
  const t2 = await call(fan.access_token, 'GET', '/v1/me');
  const tBad = await call(fan.access_token, 'PATCH', '/v1/me', { theme: 'neon' });
  const t3 = await call(fan.access_token, 'PATCH', '/v1/me', { theme: null });
  check('tema akun: simpan light, tolak nilai tak dikenal (400), reset ke default', t1.data?.theme === 'light' && t2.data?.theme === 'light' && tBad.status === 400 && t3.status === 200 && t3.data?.theme === null, [t1.data?.theme, t2.data?.theme, tBad.status, t3.data?.theme]);
  const cfgT = await call(null, 'GET', '/v1/platform/config');
  check('default tema aplikasi dengar publik = dark', cfgT.data?.settings?.['appearance.player_theme'] === 'dark', cfgT.data?.settings?.['appearance.player_theme']);
}
// UU PDP: riwayat consent (append-only, tanpa duplikat) & ekspor data pribadi lintas service.
{
  const before = await call(fan.access_token, 'GET', '/v1/me/consents/history?limit=500');
  const n0 = before.data?.data?.length ?? -1;
  const cur = (await call(fan.access_token, 'GET', '/v1/me/consents')).data?.data?.find((c: any) => c.purpose === 'marketing');
  const flip = !(cur?.granted ?? false);
  const c1 = await call(fan.access_token, 'PUT', '/v1/me/consents', { purpose: 'marketing', granted: flip });
  const c2 = await call(fan.access_token, 'PUT', '/v1/me/consents', { purpose: 'marketing', granted: flip });
  const after = await call(fan.access_token, 'GET', '/v1/me/consents/history?limit=500');
  check('riwayat consent: perubahan tercatat sekali, pengulangan nilai sama tidak', c1.status === 200 && c2.status === 200 && after.data?.data?.length === n0 + 1 && after.data.data[0].purpose === 'marketing' && after.data.data[0].granted === flip, [n0, after.data?.data?.length]);
  const bad = await call(fan.access_token, 'PUT', '/v1/me/consents', { purpose: 'lainnya', granted: true });
  check('consent: tujuan tak dikenal ditolak (400)', bad.status === 400, bad.status);
  const anon = await call(null, 'GET', '/v1/me/export');
  check('ekspor data butuh login (401)', anon.status === 401, anon.status);
  const ex = await call(fan.access_token, 'GET', '/v1/me/export');
  const s = ex.data?.sections ?? {};
  check(
    'ekspor data pribadi: profil, consent & riwayat, plus bagian library/playback/notification/finance/ticketing',
    ex.status === 200 && s.profile?.rows?.[0]?.id === fan.user.id && Array.isArray(s.consent_history?.rows) && ex.data.unavailable_services?.length === 0 &&
      ['library.likes', 'playback.qualified_streams', 'notification.notifications', 'finance.invoices', 'ticketing.tickets'].every((k) => Array.isArray(s[k]?.rows)),
    [ex.status, ex.data?.unavailable_services, Object.keys(s)],
  );
  const blob = JSON.stringify(ex.data);
  check('ekspor tidak memuat rahasia (kunci QR, TOTP, NIK terenkripsi, kunci lisensi offline)', !/"secret"|totp_secret|id_number_enc|wrapped_key|public_key|token_hash/.test(blob));
  const ex2 = await call(fan.access_token, 'GET', '/v1/me/export');
  check('ekspor dibatasi frekuensinya (429)', ex2.status === 429, ex2.status);
  const gw = await call(null, 'GET', '/internal/users/x/export');
  check('/internal/users/*/export tidak terekspos (404)', gw.status === 404, gw.status);
}
const bad = await call('rusak.token.x', 'GET', '/v1/me');
check('token rusak ditolak di gateway (401)', bad.status === 401);
const internal = await call(null, 'GET', '/internal/tracks/x/media');
check('/internal/* tidak terekspos (404)', internal.status === 404);
const ref = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'refresh_token', refresh_token: fan.refresh_token });
const reuse = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'refresh_token', refresh_token: fan.refresh_token });
check('refresh token berotasi & reuse ditolak', ref.status === 200 && reuse.status === 401, [ref.status, reuse.status]);
const F = ref.data.access_token as string;

console.log('\n▶ Login sosial (provider simulasi dev)');
{
  /** GET tanpa mengikuti redirect; Location dikembalikan sebagai path (origin web PUBLIC_WEB_URL bisa berbeda dari gateway). */
  const hop = async (path: string, cookie?: string) => {
    for (let attempt = 0; ; attempt++) {
      const r = await fetch(BASE + path, { redirect: 'manual', headers: cookie ? { cookie } : {} });
      if (r.status === 429 && attempt < 2) {
        await new Promise((res) => setTimeout(res, 31_000));
        continue;
      }
      const loc = r.headers.get('location') ?? '';
      const u = loc ? new URL(loc, 'http://x') : null;
      return { status: r.status, path: u ? u.pathname + u.search : '', params: u?.searchParams ?? new URLSearchParams(), setCookie: r.headers.get('set-cookie') ?? '' };
    }
  };
  const flow = async (email: string, next = '/app/library', name = 'Pendengar Sosial') => {
    const s = await hop(`/v1/auth/oauth/dev/start?${new URLSearchParams({ next, intent: 'fan' })}`);
    const cookie = /rave_oauth=[^;]+/.exec(s.setCookie)?.[0] ?? '';
    const a = await hop(`/v1/auth/oauth/dev/authorize?${new URLSearchParams({ state: s.params.get('state') ?? '', email, name })}`, cookie);
    const cb = await hop(a.path, cookie);
    return { s, cookie, a, cb };
  };
  const prov = await call(null, 'GET', '/v1/auth/oauth/providers');
  check('provider aktif memuat "dev" (development)', prov.status === 200 && prov.data?.providers?.includes('dev'), prov.data);
  const email = `sosial.${Date.now()}@rave.test`;
  const f1 = await flow(email);
  check('start: 302 ke halaman otorisasi + cookie pengikat HttpOnly', f1.s.status === 302 && f1.s.path.startsWith('/v1/auth/oauth/dev/authorize') && /HttpOnly/i.test(f1.s.setCookie) && !!f1.cookie, [f1.s.status, f1.s.path, f1.s.setCookie]);
  check('callback: kembali ke /login dengan kode sekali pakai, next & intent dipertahankan', f1.cb.status === 302 && f1.cb.path.startsWith('/login?') && !!f1.cb.params.get('oauth_code') && f1.cb.params.get('next') === '/app/library' && f1.cb.params.get('intent') === 'fan', f1.cb.path);
  const tk = await call(null, 'POST', '/v1/auth/token', { grant_type: 'oauth_code', code: f1.cb.params.get('oauth_code') });
  check('kode ditukar menjadi token; akun baru memakai email terverifikasi & nama provider', tk.status === 200 && tk.data?.user?.email === email && tk.data?.user?.display_name === 'Pendengar Sosial' && !!tk.data?.refresh_token, tk.data?.user ?? tk.data);
  const again = await call(null, 'POST', '/v1/auth/token', { grant_type: 'oauth_code', code: f1.cb.params.get('oauth_code') });
  check('kode masuk sekali pakai (pemakaian kedua 401)', again.status === 401, again.status);
  const replay = await hop(f1.a.path, f1.cookie);
  check('state sekali pakai: callback diulang → oauth_error', !!replay.params.get('oauth_error') && !replay.params.get('oauth_code'), replay.path);
  const s2 = await hop('/v1/auth/oauth/dev/start');
  const a2 = await hop(`/v1/auth/oauth/dev/authorize?${new URLSearchParams({ state: s2.params.get('state') ?? '', email })}`);
  const noCookie = await hop(a2.path);
  check('callback dari browser lain (tanpa cookie pengikat) ditolak', !!noCookie.params.get('oauth_error') && !noCookie.params.get('oauth_code'), noCookie.path);
  const link = await flow(SEED.emails.fan, '//evil.example/x');
  const lt = await call(null, 'POST', '/v1/auth/token', { grant_type: 'oauth_code', code: link.cb.params.get('oauth_code') });
  check('email terverifikasi yang sudah terdaftar ditautkan ke akun yang sama', lt.status === 200 && lt.data?.user?.id === fan.user.id, [lt.status, lt.data?.user?.id, fan.user.id]);
  check('next ke origin lain dibuang (cegah open redirect)', link.cb.params.get('next') === null, link.cb.path);
  const bad = await hop('/v1/auth/oauth/google/start');
  check('provider tanpa kredensial → kembali ke /login dengan pesan', bad.status === 302 && !!bad.params.get('oauth_error'), bad.path);
  // Alur aplikasi desktop/mobile: peluncuran → konfirmasi kode di browser → polling token.
  const ln = await call(null, 'POST', '/v1/auth/oauth/dev/app', { client: 'mobile' });
  check('aplikasi: peluncuran berisi start_path relatif, poll_token & kode pencocokan', ln.status === 200 && ln.data?.start_path?.startsWith('/v1/auth/oauth/dev/start?app=') && /^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(ln.data?.user_code ?? ''), ln.data);
  const poll = () => call(null, 'POST', '/v1/auth/oauth/poll', { poll_token: ln.data?.poll_token });
  check('aplikasi: polling sebelum login → 428 authorization_pending', (await poll()).status === 428);
  const conf = await fetch(BASE + ln.data.start_path).then((r) => r.text());
  check('aplikasi: browser menampilkan konfirmasi dengan kode yang sama', conf.includes(ln.data.user_code) && conf.includes('confirm=1'));
  const as = await hop(`${ln.data.start_path}&confirm=1`);
  const aa = await hop(`/v1/auth/oauth/dev/authorize?${new URLSearchParams({ state: as.params.get('state') ?? '', email: `app.${Date.now()}@rave.test`, name: 'Pengguna Aplikasi' })}`);
  const done = await fetch(BASE + aa.path).then(async (r) => ({ status: r.status, html: await r.text() }));
  check('aplikasi: callback tanpa cookie diterima & menampilkan "Berhasil masuk"', done.status === 200 && done.html.includes('Berhasil masuk'), done.status);
  const pt = await poll();
  check('aplikasi: polling setelah login → token akun baru', pt.status === 200 && pt.data?.user?.display_name === 'Pengguna Aplikasi' && !!pt.data?.refresh_token, pt.data?.user ?? pt.data);
  check('aplikasi: token hanya bisa diambil sekali (410)', (await poll()).status === 410);
}

console.log('\n▶ Streaming (fan)');
const home = await call(F, 'GET', '/v1/catalog/home?city=Bandung');
check('beranda: quick picks & section', home.data?.quick_picks?.length === 6 && home.data?.sections?.length > 0);
const search = await call(F, 'GET', '/v1/catalog/search?q=hujn');
check('pencarian toleran typo ("hujn")', search.data?.tracks?.some((t: any) => /hujan/i.test(t.title)), search.data?.tracks?.map((t: any) => t.title));
const track = search.data.tracks[0];
const sess = await call(F, 'POST', '/v1/playback/sessions', { track_id: track.id, quality: 'lossless' });
check('sesi playback + URL bertanda tangan', [200, 201].includes(sess.status) && !!sess.data.stream_url && !sess.data.preview_only, sess.data);
// HQ & Lossless khusus Premium: fan Gratis diturunkan ke AAC 160, Premium mendapat AAC 320.
check('fan Gratis minta Lossless → AAC 160 (quality_capped=premium)', sess.data?.quality === 'normal' && sess.data.codec_label === 'AAC 160' && sess.data.quality_capped === 'premium', sess.data);
const P2 = (await login(SEED.emails.premium)).access_token;
const premSess = await call(P2, 'POST', '/v1/playback/sessions', { track_id: track.id, quality: 'high' });
check('fan Premium minta Tinggi → AAC 320', premSess.data?.quality === 'high' && premSess.data.codec_label === 'AAC 320' && premSess.data.quality_capped === null, premSess.data);
const stream = await call(null, 'GET', sess.data.stream_url);
check('stream 302 ke media', stream.status === 302, stream.status);
const tampered = await call(null, 'GET', sess.data.stream_url.replace(/sig=../, 'sig=00'));
check('URL dimanipulasi ditolak', tampered.status === 403, tampered.status);
const anon = await call(null, 'POST', '/v1/playback/sessions', { track_id: track.id, quality: 'auto' });
check('anonim = pratinjau 30 dtk', anon.data?.preview_only === true && anon.data?.preview_ms === 30000, anon.data);
// #8: batas pratinjau ditegakkan di server — stream anonim bukan 302 ke berkas penuh, hanya potongan awal, Range di luar potongan ditolak.
{
  const fullSess = await call(F, 'POST', '/v1/playback/sessions', { track_id: track.id, quality: 'auto' });
  const full = await fetch(BASE + fullSess.data.stream_url, { redirect: 'manual' });
  const fullLen = Number(full.headers.get('content-length') ?? (await full.arrayBuffer()).byteLength);
  const pv = await fetch(BASE + anon.data.stream_url, { redirect: 'manual' });
  const pvBytes = (await pv.arrayBuffer()).byteLength;
  check('pratinjau anonim: stream bukan 302 & hanya potongan awal (#8)', pv.status === 200 && pvBytes > 0 && (fullLen === 0 || pvBytes < fullLen), [pv.status, pvBytes, fullLen]);
  const far = await fetch(BASE + anon.data.stream_url, { headers: { range: `bytes=${pvBytes + 1000}-` }, redirect: 'manual' });
  check('pratinjau anonim: Range di luar potongan → 416 (#8)', far.status === 416, far.status);
}

// Lagu dengan master unggahan (rendisi AAC nyata) — dipakai uji unduhan offline (P-7) di akhir.
let offlineTrackId: string | null = null;
console.log('\n▶ Master multi-format & rendisi (Artist Studio)');
{
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const FFM = createRequire(import.meta.url)('ffmpeg-static') as string;
  const AT = (await login(SEED.emails.artist)).access_token;
  const flacPath = `${tmpdir()}/rave-e2e-${process.pid}.flac`;
  execFileSync(FFM, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=96000:duration=3', '-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24', flacPath]);
  const flac = readFileSync(flacPath);
  rmSync(flacPath, { force: true });
  // MIME kosong (umum untuk .flac di browser Windows) → ditentukan dari ekstensi.
  const init = await call(AT, 'POST', '/v1/studio/uploads', { kind: 'audio', filename: 'e2e-master.flac', content_type: '', size: flac.length });
  const put = await fetch(BASE + init.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${AT}`, 'content-type': 'application/octet-stream' }, body: new Uint8Array(flac) });
  const up = await put.json();
  check('upload master FLAC 24/96: probe lossless + antre transcoding', put.status === 200 && up.meta?.lossless === true && up.meta?.bit_depth === 24 && up.meta?.sample_rate === 96000 && up.transcode_status === 'pending', up);
  const done = await until(() => call(AT, 'GET', `/v1/studio/uploads/${init.data?.upload_id}`), (r) => ['done', 'failed'].includes(r.data?.transcode_status), 90_000, 1000);
  // Kebijakan kualitas (default transcoding.lossless_mode = on_demand, batas 16/44,1): FLAC 16/44,1 dibuat saat diminta Premium,
  // bukan saat unggah (hemat storage & bandwidth). Rendisi lossy tetap dibuat; QC teknis tersimpan di audio_meta.qc.
  check('transcoding → AAC 64/160/320 (FLAC on-demand, tidak eager); QC & loudness terukur', done.data?.transcode_status === 'done' && Object.keys(done.data.renditions ?? {}).sort().join() === 'high,low,normal' && done.data?.audio_meta?.qc?.version === 1 && Number.isFinite(done.data?.audio_meta?.loudness?.integrated_lufs), done.data);
  const baseUrl = String(up.public_url).replace(/\.flac$/, '');
  // Batch 2 — split hak wajib disetujui semua pihak sebelum QC meloloskan rilis; undangan dikirim ke pihak.
  {
    const png = pngSquare(400);
    const art = await call(AT, 'POST', '/v1/studio/uploads', { kind: 'artwork', filename: 'e2e-cover.png', content_type: 'image/png', size: png.length });
    const artPut = await fetch(BASE + art.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${AT}`, 'content-type': 'image/png' }, body: new Uint8Array(png) });
    const artUp = await artPut.json();
    const rel = await call(AT, 'POST', '/v1/studio/releases', {
      artist_id: SEED.artists[0].id, title: `E2E Split ${Date.now()}`, type: 'SINGLE', genre: 'indie-pop', release_date: '2026-01-01', cover_url: artUp.public_url,
      tracks: [{ title: 'E2E Split Track', audio_url: up.public_url, duration_ms: 3000 }],
    });
    const trackId = rel.data?.tracks?.[0]?.id;
    offlineTrackId = trackId ?? null;
    const invitee = `e2e-split-${Date.now()}@rave.test`;
    const sp = await call(AT, 'PUT', `/v1/studio/tracks/${trackId}/splits`, {
      master: [{ party_name: 'Senja Kolektif', pct: 70 }, { party_name: 'Produser Tamu', email: invitee, pct: 30 }],
      publishing: [{ party_name: 'Senja Kolektif', pct: 100 }],
    });
    const sub = await call(AT, 'POST', `/v1/studio/releases/${rel.data?.id}/submit`, {});
    check('rilis dengan master unggahan & split diajukan (IN_REVIEW)', rel.status === 201 && sp.status === 200 && sub.data?.status === 'IN_REVIEW', [rel.status, rel.data?.detail, sp.status, sub.status, sub.data?.errors ?? sub.data?.detail]);
    const qcList = await call(admin.access_token, 'GET', '/v1/admin/qc/releases');
    const qcRow = qcList.data?.data?.find((r: any) => r.id === rel.data?.id);
    check('QC melihat peringatan split belum disetujui', qcRow?.qc_warnings?.some((w: string) => /belum disetujui/.test(w)), qcRow?.qc_warnings);
    // Sejak b1c14de persetujuan split opsional (`catalog.qc_require_split_approval`, default mati) — uji mode wajib.
    const saSplit = await login(SEED.emails.superadmin);
    const reqOn = await call(saSplit.access_token, 'PUT', '/v1/admin/platform/settings', { changes: { 'catalog.qc_require_split_approval': true }, reason: 'uji e2e split wajib' });
    check('pengaturan: persetujuan split wajib diaktifkan', reqOn.status === 200, [reqOn.status, reqOn.data?.detail]);
    await new Promise((r) => setTimeout(r, 2000)); // propagasi pengaturan (LISTEN/NOTIFY) ke catalog
    const blocked = await call(admin.access_token, 'POST', `/v1/admin/qc/releases/${rel.data?.id}/decision`, { approve: true });
    check('QC tidak bisa menyetujui rilis sebelum semua split disetujui (409)', blocked.status === 409, blocked.status);
    const inv = await login(invitee);
    const pend = await call(inv.access_token, 'GET', '/v1/studio/splits/pending');
    const mineSplit = pend.data?.data?.find((x: any) => x.track_id === trackId);
    const ok = mineSplit ? await call(inv.access_token, 'POST', `/v1/studio/splits/${mineSplit.id}/approve`, {}) : { status: 0 };
    check('pihak yang diundang menyetujui bagiannya', ok.status === 200, [pend.status, ok.status]);
    const approved = await call(admin.access_token, 'POST', `/v1/admin/qc/releases/${rel.data?.id}/decision`, { approve: true });
    check('setelah semua split disetujui, QC menyetujui rilis', approved.status === 200 && ['LIVE', 'SCHEDULED'].includes(approved.data?.status), [approved.status, approved.data?.status]);
    await call(saSplit.access_token, 'POST', '/v1/admin/platform/settings/reset', { keys: ['catalog.qc_require_split_approval'], reason: 'selesai uji e2e split' });
    // Amplop spektrum LCD pemutar (kontrak bersama web/desktop/mobile): rilis LIVE → worker membuat amplop di latar.
    {
      const path = `/v1/catalog/tracks/${trackId}/spectrum`;
      const first = await call(null, 'GET', path);
      check('spektrum: lagu LIVE → 202 {status:pending} atau langsung 200', (first.status === 202 && first.data?.status === 'pending') || first.status === 200, [first.status, first.data]);
      const sp = await until(() => call(null, 'GET', path), (r) => r.status === 200, 60_000, 1000);
      const bytes = Buffer.from(String(sp.data?.data ?? ''), 'base64');
      const frames = Math.ceil((sp.data?.duration_ms / 1000) * 20);
      check(
        'spektrum: 200 dengan bentuk kontrak (fps 20, 32 pita, frames = ceil(durasi×fps), data = frames×bands byte)',
        sp.status === 200 && sp.data.track_id === trackId && sp.data.version === 1 && sp.data.fps === 20 && sp.data.bands === 32 &&
          Math.abs(sp.data.duration_ms - 3000) <= 50 && sp.data.frames === frames && bytes.length === sp.data.frames * 32,
        [sp.status, sp.data && { ...sp.data, data: String(sp.data.data).slice(0, 40) }],
      );
      // Master e2e = sinus 440 Hz → pita terkuat di tengah lagu = pita 440 Hz (indeks 12 dari 32, log 40 Hz–16 kHz).
      const mid = [...bytes.subarray(30 * 32, 31 * 32)];
      check('spektrum: sinus 440 Hz menyalakan pita yang tepat (frame-major)', mid.indexOf(Math.max(...mid)) === 12 && Math.max(...mid) >= 250, mid);
      const etag = sp.headers.get('etag');
      check('spektrum: cache publik 1 hari + ETag track_id+versi', /public, max-age=86400/.test(sp.headers.get('cache-control') ?? '') && etag === `"${trackId}-v1"`, [sp.headers.get('cache-control'), etag]);
      const nm = await fetch(BASE + path, { headers: { 'if-none-match': etag ?? '' } });
      check('spektrum: If-None-Match → 304', nm.status === 304, nm.status);
      const unknown = await call(null, 'GET', `/v1/catalog/tracks/${crypto.randomUUID()}/spectrum`);
      const junk = await call(null, 'GET', '/v1/catalog/tracks/bukan-uuid/spectrum');
      check('spektrum: lagu tidak dikenal / id rusak → 404 {error:not_found}', unknown.status === 404 && unknown.data?.error === 'not_found' && junk.status === 404, [unknown.status, unknown.data, junk.status]);
    }
    // Ganti sampul: rilis LIVE → menunggu QC (sampul lama tetap tayang); URL eksternal ditolak.
    const ext = await call(AT, 'PUT', `/v1/studio/releases/${rel.data?.id}/cover`, { cover_url: 'https://example.com/x.jpg' });
    check('sampul dari URL eksternal ditolak (422)', ext.status === 422, ext.status);
    const png2 = pngSquare(500);
    const art2 = await call(AT, 'POST', '/v1/studio/uploads', { kind: 'artwork', filename: 'e2e-cover-2.png', content_type: 'image/png', size: png2.length });
    const art2Up = await (await fetch(BASE + art2.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${AT}`, 'content-type': 'image/png' }, body: new Uint8Array(png2) })).json();
    const sub2 = await call(AT, 'PUT', `/v1/studio/releases/${rel.data?.id}/cover`, { cover_url: art2Up.public_url });
    check('ganti sampul rilis LIVE → menunggu tinjauan, sampul lama tetap', sub2.status === 200 && sub2.data?.pending_cover?.url === art2Up.public_url && sub2.data?.cover_url === artUp.public_url, [sub2.status, sub2.data?.pending_cover, sub2.data?.cover_url]);
    const pubRel = await call(null, 'GET', `/v1/catalog/releases/${rel.data?.id}`);
    check('API publik tetap menampilkan sampul lama & tidak membocorkan pengajuan', pubRel.data?.cover_url === artUp.public_url && !('pending_cover' in (pubRel.data ?? {})), [pubRel.status, pubRel.data?.cover_url]);
    const coverQ = await call(admin.access_token, 'GET', '/v1/admin/qc/covers');
    check('antrean QC memuat pengajuan sampul', coverQ.data?.data?.some((c: any) => c.id === rel.data?.id && c.pending_cover === art2Up.public_url), coverQ.data?.data?.length);
    const ok2 = await call(admin.access_token, 'POST', `/v1/admin/qc/covers/${rel.data?.id}/decision`, { approve: true });
    const relAfter = await call(null, 'GET', `/v1/catalog/releases/${rel.data?.id}`);
    check('QC menyetujui → sampul baru tayang', ok2.status === 200 && relAfter.data?.cover_url === art2Up.public_url, [ok2.status, relAfter.data?.cover_url]);
    const notifC = await until(() => call(AT, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Sampul rilis diperbarui'), 15000, 1000);
    check('artis dinotifikasi hasil tinjauan sampul', notifC.data?.data?.some((n: any) => n.title === 'Sampul rilis diperbarui'));
    (globalThis as any).__e2eCoverRelease = rel.data?.id;
    (globalThis as any).__e2eUploadedTrack = trackId;
    // Lirik dari Studio: LRC tersinkron / teks biasa, validasi, tampil di API publik, tidak bisa untuk lagu artis lain.
    {
      const lrc = '[ti:E2E]\n[00:00.50] Baris pertama\n[00:01.80] Baris kedua';
      const putL = await call(AT, 'PUT', `/v1/studio/tracks/${trackId}/lyrics`, { mode: 'synced', text: lrc, language: 'id' });
      const pubL = await call(null, 'GET', `/v1/catalog/tracks/${trackId}/lyrics`);
      check('lirik: LRC tersinkron disimpan & tampil di API publik', putL.status === 200 && pubL.data?.synced === true && pubL.data?.lines?.[1]?.time_ms === 1800, [putL.status, putL.data?.detail, pubL.data?.lines]);
      const badL = await call(AT, 'PUT', `/v1/studio/tracks/${trackId}/lyrics`, { mode: 'synced', text: '[00:00.50] ok\ntanpa waktu' });
      const longL = await call(AT, 'PUT', `/v1/studio/tracks/${trackId}/lyrics`, { mode: 'synced', text: '[59:00.00] melebihi durasi' });
      check('lirik: baris tanpa stempel waktu / melebihi durasi lagu ditolak (422)', badL.status === 422 && badL.data?.line === 2 && longL.status === 422, [badL.status, badL.data?.line, longL.status]);
      const plainL = await call(AT, 'PUT', `/v1/studio/tracks/${trackId}/lyrics`, { mode: 'plain', text: 'Bait satu\n\n\nBait dua' });
      const getL = await call(AT, 'GET', `/v1/studio/tracks/${trackId}/lyrics`);
      check('lirik: teks biasa disimpan (tidak tersinkron)', plainL.status === 200 && getL.data?.lyrics?.synced === false && getL.data?.lyrics?.text === 'Bait satu\n\nBait dua', getL.data);
      const outsider = await login(SEED.emails.promotor);
      const foreign = await call(outsider.access_token, 'PUT', `/v1/studio/tracks/${trackId}/lyrics`, { mode: 'plain', text: 'x' });
      check('lirik: pengguna yang bukan pengelola artis tidak bisa mengubah (403/404)', [403, 404].includes(foreign.status), foreign.status);
    }
    // Edit rilis LIVE: pengajuan perubahan → QC → tayang; tanggal rilis LIVE terkunci; data lama tetap tayang.
    {
      const relId = rel.data?.id;
      const before = await call(null, 'GET', `/v1/catalog/releases/${relId}`);
      const dateLive = await call(AT, 'PUT', `/v1/studio/releases/${relId}/changes`, { release_date: '2099-01-01' });
      check('edit rilis: tanggal rilis yang sudah tayang ditolak (422)', dateLive.status === 422, [dateLive.status, dateLive.data?.detail]);
      const noop = await call(AT, 'PUT', `/v1/studio/releases/${relId}/changes`, { title: before.data?.title });
      check('edit rilis: pengajuan tanpa perubahan ditolak (400)', noop.status === 400, noop.status);
      const newTitle = `${before.data?.title} (Remaster)`;
      const ch = await call(AT, 'PUT', `/v1/studio/releases/${relId}/changes`, { title: newTitle, tracks: [{ id: trackId, title: 'E2E Split Track (Edit)' }], note: 'uji e2e' });
      const pubMid = await call(null, 'GET', `/v1/catalog/releases/${relId}`);
      check(
        'edit rilis: perubahan diajukan, data lama tetap tayang',
        ch.status === 200 && ch.data?.pending_changes?.release?.title === newTitle && pubMid.data?.title === before.data?.title && !('pending_changes' in (pubMid.data ?? {})),
        [ch.status, ch.data?.detail, pubMid.data?.title],
      );
      const queue = await call(admin.access_token, 'GET', '/v1/admin/qc/changes');
      check('edit rilis: antrean QC memuat pengajuan', queue.data?.data?.some((c: any) => c.id === relId && c.changes?.release?.title === newTitle), queue.data?.data?.length);
      const noReason = await call(admin.access_token, 'POST', `/v1/admin/qc/changes/${relId}/decision`, { approve: false });
      const ok3 = await call(admin.access_token, 'POST', `/v1/admin/qc/changes/${relId}/decision`, { approve: true });
      const after = await call(null, 'GET', `/v1/catalog/releases/${relId}`);
      check(
        'edit rilis: QC menyetujui → judul rilis & lagu baru tayang (tolak tanpa alasan = 400)',
        noReason.status === 400 && ok3.status === 200 && after.data?.title === newTitle && after.data?.tracks?.[0]?.title === 'E2E Split Track (Edit)',
        [noReason.status, ok3.status, after.data?.title, after.data?.tracks?.[0]?.title],
      );
      const notifE = await until(() => call(AT, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Perubahan rilis diterapkan'), 15000, 1000);
      check('edit rilis: artis dinotifikasi hasil tinjauan', notifE.data?.data?.some((n: any) => n.title === 'Perubahan rilis diterapkan'));
      const draftEdit = await call(AT, 'PUT', `/v1/studio/releases/${relId}/changes`, {});
      check('edit rilis: pengajuan kosong ditolak', [400, 422].includes(draftEdit.status), draftEdit.status);
    }
    // Tarik rilis dari tinjauan (IN_REVIEW → DRAFT) agar bisa diedit.
    {
      const r2 = await call(AT, 'POST', '/v1/studio/releases', {
        artist_id: SEED.artists[0].id, title: `E2E Withdraw ${Date.now()}`, type: 'SINGLE', genre: 'pop', release_date: '2026-01-01', cover_url: artUp.public_url,
        tracks: [{ title: 'E2E Withdraw Track', audio_url: up.public_url, duration_ms: 3000 }],
      });
      const t2 = r2.data?.tracks?.[0]?.id;
      await call(AT, 'PUT', `/v1/studio/tracks/${t2}/splits`, { master: [{ party_name: 'Senja Kolektif', pct: 100 }], publishing: [{ party_name: 'Senja Kolektif', pct: 100 }] });
      const sub3 = await call(AT, 'POST', `/v1/studio/releases/${r2.data?.id}/submit`, {});
      const wd = await call(AT, 'POST', `/v1/studio/releases/${r2.data?.id}/withdraw`, {});
      const wd2 = await call(AT, 'POST', `/v1/studio/releases/${r2.data?.id}/withdraw`, {});
      const edit = await call(AT, 'PATCH', `/v1/studio/releases/${r2.data?.id}`, { title: 'E2E Withdraw (diedit)' });
      check(
        'tarik dari tinjauan → DRAFT & bisa diedit; tarik dua kali ditolak (409)',
        sub3.data?.status === 'IN_REVIEW' && wd.status === 200 && wd.data?.status === 'DRAFT' && wd2.status === 409 && edit.status === 200 && edit.data?.title === 'E2E Withdraw (diedit)',
        [sub3.status, sub3.data?.status ?? sub3.data?.errors, wd.status, wd.data?.status, wd2.status, edit.status],
      );
      const hidden = await call(null, 'GET', `/v1/catalog/tracks/${t2}/spectrum`);
      check('spektrum: lagu dari rilis yang belum tayang (DRAFT) → 404', hidden.status === 404 && hidden.data?.error === 'not_found', [hidden.status, hidden.data]);
    }
    // Profil artis (Artist Studio): foto/banner hanya unggahan Studio; tautan sosial divalidasi & tampil di API publik.
    {
      const aid = SEED.artists[0].id;
      const before = await call(null, 'GET', `/v1/catalog/artists/${aid}`);
      const extImg = await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, { image_url: 'https://example.com/me.jpg' });
      const extBanner = await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, { cover_url: 'https://example.com/banner.jpg' });
      check('profil: foto/banner dari URL eksternal ditolak (422)', extImg.status === 422 && extBanner.status === 422, [extImg.status, extBanner.status]);
      const badHost = await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, { links: [{ platform: 'instagram', url: 'https://evil.example.com/rave' }] });
      const badHttp = await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, { links: [{ platform: 'website', url: 'http://band.example.id' }] });
      const dup = await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, { links: [{ platform: 'spotify', url: 'https://open.spotify.com/artist/a' }, { platform: 'spotify', url: 'https://open.spotify.com/artist/b' }] });
      check('profil: tautan host salah / http / platform ganda ditolak (422)', badHost.status === 422 && badHttp.status === 422 && dup.status === 422, [badHost.status, badHttp.status, dup.status]);
      const okP = await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, {
        image_url: before.data?.image_url, // nilai lama (demo-art seed) tetap sah bila tidak diubah
        links: [{ platform: 'instagram', url: 'instagram.com/senjakolektif' }, { platform: 'website', url: 'https://senja.example.id' }],
      });
      check('profil: tautan valid disimpan & dinormalisasi', okP.status === 200 && okP.data?.links?.[0]?.url === 'https://instagram.com/senjakolektif' && okP.data?.links?.length === 2, [okP.status, okP.data?.detail, okP.data?.links]);
      const pubA = await call(null, 'GET', `/v1/catalog/artists/${aid}`);
      check('profil: API publik artis mengembalikan tautan', pubA.data?.links?.length === 2 && pubA.data?.image_url === before.data?.image_url, pubA.data?.links);
      const other = await call(AT, 'PATCH', `/v1/studio/artists/${SEED.artists[1].id}`, { bio: 'x' });
      check('profil: tidak bisa mengubah artis lain (403/404)', [403, 404].includes(other.status), other.status);
      await call(AT, 'PATCH', `/v1/studio/artists/${aid}`, { links: [] });
    }
  }
  const std = await fetch(`${BASE}${baseUrl}.normal.m4a`);
  check('rendisi standar dapat diputar (audio/mp4)', std.status === 200 && std.headers.get('content-type') === 'audio/mp4', std.status);
  const [hq, ll] = await Promise.all([fetch(`${BASE}${baseUrl}.high.m4a`), fetch(`${BASE}${baseUrl}.lossless.flac`)]);
  check('rendisi Premium tanpa URL bertanda tangan ditolak (403)', hq.status === 403 && ll.status === 403, [hq.status, ll.status]);
  const raw = await fetch(`${BASE}${up.public_url}`, { headers: { range: 'bytes=0-99' } });
  check('master mentah tanpa tanda tangan ditolak (403) — audit A2', raw.status === 403, raw.status);
  const rng = await fetch(`${BASE}${baseUrl}.normal.m4a`, { headers: { range: 'bytes=0-99' } });
  check('media mendukung Range (206) untuk seek', rng.status === 206 && (await rng.arrayBuffer()).byteLength === 100, rng.status);
  // ADR-0009: saklar akses rendisi gratis public → sign → enforce → public (tanpa restart).
  {
    const SA = (await login(SEED.emails.superadmin)).access_token;
    const free = `${BASE}${baseUrl}.normal.m4a`;
    const setMode = (v: string) => call(SA, 'PUT', '/v1/admin/platform/settings', { changes: { 'streaming.free_rendition_access': v }, reason: 'uji e2e akses rendisi' });
    const play = async (token: string | null) => {
      const s = await call(token, 'POST', '/v1/playback/sessions', { track_id: (globalThis as any).__e2eUploadedTrack, quality: 'normal' });
      const r = await fetch(BASE + s.data?.stream_url, { redirect: 'manual' });
      await r.body?.cancel();
      return { status: r.status, location: r.headers.get('location') ?? '' };
    };
    // Setelan sampai ke service lewat LISTEN/NOTIFY: tunggu kondisi, bukan jeda tetap.
    const until = async (ok: () => Promise<boolean>) => {
      for (let i = 0; i < 40; i++) {
        if (await ok()) return true;
        await new Promise((r) => setTimeout(r, 250));
      }
      return false;
    };
    try {
      await setMode('sign');
      const signed = await until(async () => /[?&]sig=/.test((await play(F)).location));
      const bare = await fetch(free);
      await bare.body?.cancel();
      check('rendisi gratis mode sign: sesi menerbitkan URL bertanda tangan, tautan lama masih 200', signed && bare.status === 200, [signed, bare.status]);
      await setMode('enforce');
      const closed = await until(async () => {
        const r = await fetch(free);
        await r.body?.cancel();
        return r.status === 403;
      });
      const s = await play(F);
      const seek = await fetch(BASE + s.location, { headers: { range: 'bytes=100-199' } });
      check('rendisi gratis mode enforce: tanpa tanda tangan 403, lewat sesi 302 → 206', closed && s.status === 302 && seek.status === 206 && (await seek.arrayBuffer()).byteLength === 100, [closed, s.status, seek.status]);
      const anon = await play(null);
      check('rendisi gratis mode enforce: pratinjau anonim tetap diputar & tidak di-redirect', anon.status === 200 && !anon.location, anon);
    } finally {
      await setMode('public');
    }
    const reopened = await until(async () => {
      const r = await fetch(free);
      await r.body?.cancel();
      return r.status === 200;
    });
    check('rendisi gratis: rollback ke public berlaku tanpa restart', reopened);
  }
  const other = await call(F, 'GET', `/v1/studio/uploads/${init.data?.upload_id}`);
  check('status upload hanya untuk pemiliknya', other.status === 404 || other.status === 403, other.status);
  const bad = await call(AT, 'POST', '/v1/studio/uploads', { kind: 'audio', filename: 'bukan-audio.flac', content_type: 'audio/flac', size: 64 });
  const badPut = await fetch(BASE + bad.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${AT}`, 'content-type': 'audio/flac' }, body: new Uint8Array(64).fill(7) });
  check('berkas bukan audio ditolak (422)', badPut.status === 422, badPut.status);
}

console.log('\n▶ Sampul playlist pengguna');
{
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const FFM = createRequire(import.meta.url)('ffmpeg-static') as string;
  const img = (size: string) => {
    const f = `${tmpdir()}/rave-e2e-cover-${process.pid}-${size}.png`;
    execFileSync(FFM, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `color=c=0x5b2a6e:s=${size}`, '-frames:v', '1', f]);
    const b = readFileSync(f);
    rmSync(f, { force: true });
    return b;
  };
  const up = async (buf: Buffer) => {
    const init = await call(F, 'POST', '/v1/studio/uploads', { kind: 'artwork', purpose: 'playlist', filename: 'sampul.png', content_type: 'image/png', size: buf.length });
    const put = await fetch(BASE + init.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${F}`, 'content-type': 'image/png' }, body: new Uint8Array(buf) });
    return { status: put.status, data: await put.json() };
  };
  const pl = await call(F, 'POST', '/v1/library/playlists', { title: 'E2E Sampul', visibility: 'PRIVATE' });
  check('playlist baru tanpa sampul kustom', pl.status === 201 && pl.data?.has_custom_cover === false, pl.data);
  const ok = await up(img('600x600'));
  check('fan mengunggah sampul 600×600', ok.status === 200 && ok.data?.meta?.width === 600, ok.data);
  const set = await call(F, 'PATCH', `/v1/library/playlists/${pl.data?.id}`, { cover_url: ok.data?.public_url });
  check('sampul dipasang (has_custom_cover)', set.data?.cover_url === ok.data?.public_url && set.data?.has_custom_cover === true, set.data);
  const tiny = await up(img('100x100'));
  check('sampul < 300 px ditolak (422)', tiny.status === 422, tiny.status);
  const evil = await call(F, 'PATCH', `/v1/library/playlists/${pl.data?.id}`, { cover_url: 'javascript:alert(1)' });
  check('cover_url berbahaya ditolak (400)', evil.status === 400, evil.status);
  const clear = await call(F, 'PATCH', `/v1/library/playlists/${pl.data?.id}`, { cover_url: null });
  check('hapus sampul → otomatis lagi', clear.data?.has_custom_cover === false, clear.data);
  await call(F, 'DELETE', `/v1/library/playlists/${pl.data?.id}`);
}
const plays = await call(F, 'POST', '/v1/events/play', {
  events: [
    { session_id: sess.data.session_id, track_id: track.id, type: 'start', position_ms: 0, played_ms: 0, at: new Date().toISOString() },
    { session_id: sess.data.session_id, track_id: track.id, type: 'progress', position_ms: 45000, played_ms: 45000, at: new Date().toISOString() },
  ],
});
check('play event ≥30 dtk = qualified stream', plays.data?.qualified === 1, plays.data);
const lyrics = await call(F, 'GET', `/v1/catalog/tracks/${track.id}/lyrics`);
check('lirik tersinkron', lyrics.status === 200 && lyrics.data.synced && lyrics.data.lines.length > 5, lyrics.status);
await call(F, 'PUT', `/v1/library/likes/${track.id}`);
const liked = await call(F, 'GET', '/v1/library/likes');
check('like lagu + hidrasi dari katalog', liked.data?.data?.some((t: any) => t.id === track.id && t.title === track.title));
const pl = await call(F, 'POST', '/v1/library/playlists', { title: 'E2E Playlist' });
await call(F, 'POST', `/v1/library/playlists/${pl.data.id}/items`, { track_id: track.id });
const plGet = await call(F, 'GET', `/v1/library/playlists/${pl.data.id}`);
check('playlist dibuat & berisi lagu', plGet.data?.items?.length === 1);
{
  // Bug-hunt #5: library memvalidasi katalog (ID acak/lagu tidak tayang ditolak).
  const ghost = '00000000-0000-7000-8000-00000000dead';
  const ghostItem = await call(F, 'POST', `/v1/library/playlists/${pl.data.id}/items`, { track_id: ghost });
  const ghostLike = await call(F, 'PUT', `/v1/library/likes/${ghost}`);
  const ghostFollow = await call(F, 'PUT', `/v1/library/follows/${ghost}`);
  check('library: item/like/follow untuk ID yang tidak ada di katalog ditolak', ghostItem.status === 422 && ghostLike.status === 404 && ghostFollow.status === 404, [ghostItem.status, ghostLike.status, ghostFollow.status]);
}
await call(F, 'DELETE', `/v1/library/playlists/${pl.data.id}`);
const hist = await until(
  () => call(F, 'GET', '/v1/library/history'),
  (r) => r.data?.data?.some((t: any) => t.id === track.id),
);
check('riwayat dengar terisi via event bus (playback → library)', hist.data?.data?.some((t: any) => t.id === track.id));
const prem = await call(F, 'GET', '/v1/catalog/shows');
const premEp = await (async () => {
  for (const s of prem.data.data) {
    const d = await call(F, 'GET', `/v1/catalog/shows/${s.id}`);
    const e = d.data.episodes.find((x: any) => x.is_premium);
    if (e) return e;
  }
})();
const paywall = await call(F, 'POST', '/v1/playback/sessions', { episode_id: premEp.id, quality: 'auto' });
check('episode premium → 402 paywall', paywall.status === 402, paywall.status);

console.log('\n▶ Ticketing (fan beli → promotor check-in)');
const events = await call(null, 'GET', '/v1/ticketing/events');
check('event publik tersedia', events.data?.data?.length >= 6, events.data?.data?.length);
let ev: any = null;
let order: any = null;
const limitHit: number[] = [];
outer: for (const e of events.data.data) {
  const d = await call(null, 'GET', `/v1/ticketing/events/${e.id}`);
  for (const t of d.data.ticket_types) {
    if (t.remaining < 1 || (t.sale_starts_at && new Date(t.sale_starts_at) > new Date())) continue;
    const o = await call(F, 'POST', '/v1/ticketing/orders', { event_id: d.data.id, items: [{ ticket_type_id: t.id, quantity: 1 }] }, true);
    if (o.status === 201) {
      ev = d.data;
      order = o;
      break outer;
    }
    limitHit.push(o.status);
  }
}
if (limitHit.includes(422)) check('batas tiket per akun ditegakkan (422)', true);
check('order tiket + invoice (ticketing → finance)', order.status === 201 && order.data.invoice?.amount > 0, order.data);
const pay = await call(F, 'POST', `/v1/finance/invoices/${order.data.invoice.id}/simulate-pay`, { method: 'QRIS' }, true);
check('bayar via PG sandbox (webhook HMAC)', pay.status === 200, pay.data);
const paid = await until(
  () => call(F, 'GET', `/v1/ticketing/orders/${order.data.order.id}`),
  (r) => r.data?.status === 'PAID',
);
check('order PAID via event finance.payment.succeeded', paid.data?.status === 'PAID', paid.data?.status);
const mine = await call(F, 'GET', '/v1/ticketing/tickets/mine');
const ticket = mine.data.data.find((t: any) => t.event.id === ev.id && t.status === 'VALID');
const qr = await call(F, 'GET', `/v1/ticketing/tickets/${ticket.id}/qr`);
check('QR berputar diterbitkan', /^RAVE1\./.test(qr.data?.payload ?? ''), qr.data);
const P = promotor.access_token;
const ci = await call(P, 'POST', '/v1/ticketing/checkin', { event_id: ev.id, payload: qr.data.payload, gate: 'A' });
const ci2 = await call(P, 'POST', '/v1/ticketing/checkin', { event_id: ev.id, payload: qr.data.payload, gate: 'B' });
check('check-in OK lalu DUPLICATE', ci.data?.ok === true && ci2.data?.reason === 'DUPLICATE', [ci.data, ci2.data]);
const fanCi = await call(F, 'POST', '/v1/ticketing/checkin', { event_id: ev.id, payload: qr.data.payload, gate: 'A' });
check('fan tidak bisa check-in (403)', fanCi.status === 403, fanCi.status);

console.log('\n▶ Booking off-air + escrow (promotor ↔ manajer Senja)');
const M = manager.access_token;
const senja = SEED.artists[0].id;
const date = new Date(Date.now() + (60 + Math.floor(Math.random() * 200)) * 86400_000).toISOString().slice(0, 10);
const epk = await call(P, 'GET', `/v1/booking/artists/${senja}/epk`);
check('EPK dinamis dengan statistik streaming', epk.data?.stats?.monthly_listeners > 0 && epk.data?.stats?.top_cities?.length > 0, epk.data?.stats);
const disc = await call(P, 'GET', '/v1/booking/discovery?city=Bandung');
check('discovery + Audience Match', disc.data?.data?.length > 0 && typeof disc.data.data[0].audience_match === 'number');
const inq = await call(
  P,
  'POST',
  '/v1/booking/inquiries',
  {
    artist_id: senja,
    promotor_org_id: SEED.orgs.pensiPromotor,
    event_name: 'E2E Pensi',
    event_date: date,
    start_time: '19:00',
    duration_min: 60,
    city: 'Bandung',
    venue: 'Aula E2E',
    capacity: 800,
    category: 'PENSI',
    format: 'FULL_BAND',
    budget: 30_000_000,
    hold: true,
  },
  true,
);
check('inquiry dibuat (INQUIRY)', inq.status === 201 && inq.data.status === 'INQUIRY', inq.data);
const B = inq.data.id;
check('kontak tersamar sebelum BOOKED', String(inq.data.contact?.email ?? '').includes('*'), inq.data.contact);
const inqBody = {
  artist_id: senja, promotor_org_id: SEED.orgs.pensiPromotor, event_name: 'E2E Pensi', event_date: date, start_time: '19:00',
  duration_min: 60, city: 'Bandung', venue: 'Aula E2E', capacity: 800, category: 'PENSI', format: 'FULL_BAND', budget: 30_000_000, hold: true,
};
const dup = await call(P, 'POST', '/v1/booking/inquiries', { ...inqBody, event_name: 'Hold kedua' }, true);
check('inquiry kedua di tanggal sama → HOLD_2 (antre), bukan dobel', dup.status === 201, [dup.status, dup.data]);
const cal = await call(M, 'GET', `/v1/booking/artists/${senja}/calendar?from=${date}&to=${date}`);
check('kalender: HOLD_1 + HOLD_2', ['HOLD_1', 'HOLD_2'].every((s) => cal.data?.data?.some((c: any) => c.status === s)), cal.data?.data?.map((c: any) => c.status));
{
  // Bug-hunt #9: promotor menarik inquiry sebelum kontrak → WITHDRAWN (bukan DECLINED = ditolak artis), slot HOLD_2 dilepas.
  const wd = await call(P, 'POST', `/v1/booking/bookings/${dup.data?.id}/cancel`, { reason: 'Promotor menarik inquiry (uji e2e)' });
  check('promotor membatalkan sebelum kontrak → WITHDRAWN', wd.status === 200 && wd.data?.status === 'WITHDRAWN', [wd.status, wd.data?.status]);
}
const off = await call(M, 'POST', `/v1/booking/bookings/${B}/offers`, { fee: 32_000_000, dp_pct: 50, settlement_days_before: 7, message: 'Offer dari manajemen' }, true);
check('manajer kirim offer (NEGOTIATING)', off.data?.status === 'NEGOTIATING', off.data?.status);
const self = await call(M, 'POST', `/v1/booking/bookings/${B}/accept`);
check('tidak bisa menerima offer sendiri', self.status === 409 || self.status === 403, self.status);
const acc = await call(P, 'POST', `/v1/booking/bookings/${B}/accept`);
check('promotor terima → kontrak terbit (CONTRACT_SENT)', acc.data?.status === 'CONTRACT_SENT' && acc.data?.contract?.sha256?.length === 64, acc.data?.status);
// ---- Generated Contract: PDF draf, signed URL privat, RBAC, verifikasi publik ----
const KID = acc.data?.contract?.id;
const prev = await until(
  () => call(P, 'GET', `/v1/booking/contracts/${KID}/preview-url`),
  (r) => r.status === 200,
  60000,
  1000,
);
check('PDF draf kontrak dirender (preview-url)', prev.status === 200 && prev.data?.kind === 'DRAFT' && prev.data?.sha256?.length === 64, prev.data);
// Tanpa PDF (mis. Chromium tidak tersedia di host) langkah unduhan dicatat gagal, bukan membuat seluruh suite crash.
if (prev.status === 200 && prev.data?.url) {
  const pdfRes = await fetch(BASE + prev.data.url);
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  check('signed URL mengunduh PDF dengan hash cocok', pdfRes.status === 200 && pdfBuf.subarray(0, 5).toString() === '%PDF-' && (await import('node:crypto')).createHash('sha256').update(pdfBuf).digest('hex') === prev.data.sha256, [pdfRes.status, pdfBuf.length]);
  const tamperedPdf = await call(null, 'GET', prev.data.url.slice(0, -3) + 'abc');
  check('signed URL dimanipulasi ditolak (403)', tamperedPdf.status === 403, tamperedPdf.status);
} else {
  check('signed URL mengunduh PDF dengan hash cocok', false, 'dilewati: PDF draf tidak dirender');
  check('signed URL dimanipulasi ditolak (403)', false, 'dilewati: PDF draf tidak dirender');
}
const outsider = await call(fan.access_token, 'GET', `/v1/booking/contracts/${KID}/preview-url`);
check('pihak luar tidak bisa meminta pratinjau (403)', outsider.status === 403, outsider.status);
const vfy = await call(null, 'GET', `/v1/booking/verify/${KID}`);
check('verifikasi publik: status & hash tanpa data sensitif', vfy.status === 200 && vfy.data?.sha256 === prev.data?.sha256 && !JSON.stringify(vfy.data).match(/nik|npwp|rekening|bank|\*{4}/i), vfy.data);
const vers = await call(M, 'GET', `/v1/booking/contracts/${KID}/versions`);
check('riwayat versi memuat v1', vers.data?.data?.length === 1 && vers.data.data[0].version === 1, vers.data);
// ---- E-sign native OTP: urutan, RBAC, rate limit, sekali pakai, audit ----
const legacySign = await call(P, 'POST', `/v1/booking/bookings/${B}/sign`, { signer_name: 'Lewat jalur lama' }, true);
check('jalur tanda tangan lama tanpa OTP ditolak untuk kontrak baru (409)', legacySign.status === 409, legacySign.status);
const outOfTurn = await call(M, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('manajemen tidak bisa minta OTP sebelum giliran (409)', outOfTurn.status === 409, outOfTurn.status);
const strangerOtp = await call(fan.access_token, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('pihak luar tidak bisa minta OTP (403)', strangerOtp.status === 403, strangerOtp.status);
const otp1 = await call(P, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('promotor minta OTP (kode dev tersedia)', otp1.status === 200 && /^\d{6}$/.test(otp1.data?.dev_code ?? '') && otp1.data?.party === 'promotor', otp1.data);
const cooldown = await call(P, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('permintaan OTP beruntun dibatasi (429)', cooldown.status === 429, cooldown.status);
const wrong = await call(P, 'POST', `/v1/booking/contracts/${KID}/sign/verify-otp`, { code: otp1.data.dev_code === '000000' ? '111111' : '000000' });
check('OTP salah ditolak (422)', wrong.status === 422, wrong.data);
const okSign = await call(P, 'POST', `/v1/booking/contracts/${KID}/sign/verify-otp`, { code: otp1.data.dev_code });
check('promotor menandatangani → menunggu manajemen', okSign.data?.status === 'AWAITING_MANAGEMENT_SIGN', okSign.data);
const otpReuse = await call(P, 'POST', `/v1/booking/contracts/${KID}/sign/verify-otp`, { code: otp1.data.dev_code });
check('OTP sekali pakai & tidak bisa tanda tangan dua kali (409/422)', [409, 422].includes(otpReuse.status), otpReuse.status);
const turnNotif = await until(() => call(M, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Giliran Anda menandatangani kontrak'), 15000, 1000);
check('manajemen dinotifikasi giliran tanda tangan setelah promotor menandatangani', turnNotif.data?.data?.some((n: any) => n.title === 'Giliran Anda menandatangani kontrak'));
const stillDraft = await call(P, 'GET', `/v1/booking/contracts/${KID}/preview-url`);
check('sebelum ACTIVE pratinjau tetap DRAF', stillDraft.data?.kind === 'DRAFT', stillDraft.data?.kind);
// ---- #46: matriks peran — VIEWER/FINANCE/MEMBER tanpa KYC ditolak; MEMBER terverifikasi boleh mewakili manajemen ----
const mgmtOrgId = SEED.orgs.nadaManagement;
const roleUsers: Record<string, string> = {};
for (const role of ['VIEWER', 'FINANCE', 'MEMBER']) {
  const email = `e2e-sign-${role.toLowerCase()}-${Date.now()}@rave.test`;
  const inv46 = await call(M, 'POST', `/v1/orgs/${mgmtOrgId}/members`, { email, role });
  check(`#46: OWNER manajemen mengundang ${role} (201)`, inv46.status === 201, [inv46.status, inv46.data?.detail]);
  roleUsers[role] = (await login(email)).access_token;
}
for (const role of ['VIEWER', 'FINANCE']) {
  const rd = await call(roleUsers[role], 'GET', `/v1/booking/bookings/${B}`);
  check(`#46: ${role} manajemen boleh membaca booking (200)`, rd.status === 200, [rd.status, rd.data?.detail]);
  const wr = await call(roleUsers[role], 'POST', `/v1/booking/bookings/${B}/messages`, { body: 'tidak boleh' });
  check(`#46: ${role} manajemen ditolak mengirim pesan booking (403)`, wr.status === 403, [wr.status, wr.data?.detail]);
  const epkW = await call(roleUsers[role], 'PUT', `/v1/booking/artists/${senja}/epk`, { tagline: 'tidak boleh' });
  check(`#46: ${role} manajemen ditolak mengubah EPK (403)`, epkW.status === 403, [epkW.status, epkW.data?.detail]);
  const stuW = await call(roleUsers[role], 'PATCH', `/v1/studio/artists/${senja}`, { bio: 'tidak boleh' });
  check(`#46: ${role} manajemen ditolak menulis di Studio (403)`, stuW.status === 403, [stuW.status, stuW.data?.detail]);
  const stuR = await call(roleUsers[role], 'GET', `/v1/studio/artists/${senja}/releases`);
  check(`#46: ${role} manajemen boleh membaca Studio (200)`, stuR.status === 200, [stuR.status, stuR.data?.detail]);
  const sg = await call(roleUsers[role], 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
  check(`#46: ${role} manajemen ditolak menandatangani (403)`, sg.status === 403, [sg.status, sg.data?.detail]);
}
// #46: sisi promotor — VIEWER org promotor boleh membaca booking, tetapi tidak boleh membuat inquiry / menulis.
{
  const pvEmail = `e2e-prom-viewer-${Date.now()}@rave.test`;
  const pvInv = await call(P, 'POST', `/v1/orgs/${SEED.orgs.pensiPromotor}/members`, { email: pvEmail, role: 'VIEWER' });
  check('#46: OWNER promotor mengundang VIEWER (201)', pvInv.status === 201, [pvInv.status, pvInv.data?.detail]);
  const PV = (await login(pvEmail)).access_token;
  const pvRead = await call(PV, 'GET', `/v1/booking/bookings/${B}`);
  check('#46: VIEWER promotor boleh membaca booking (200)', pvRead.status === 200, [pvRead.status, pvRead.data?.detail]);
  const pvInq = await call(PV, 'POST', '/v1/booking/inquiries', {
    artist_id: senja, promotor_org_id: SEED.orgs.pensiPromotor, event_name: 'Uji VIEWER Promotor', event_date: date, start_time: '19:00', duration_min: 60,
    city: 'Jakarta', venue: 'Aula Uji', capacity: 300, category: 'PENSI', format: 'AKUSTIK', budget: 5_000_000,
  }, true);
  check('#46: VIEWER promotor ditolak membuat inquiry (403)', pvInq.status === 403, [pvInq.status, pvInq.data?.detail]);
  const pvMsg = await call(PV, 'POST', `/v1/booking/bookings/${B}/messages`, { body: 'tidak boleh' }, true);
  check('#46: VIEWER promotor ditolak mengirim pesan booking (403)', pvMsg.status === 403, [pvMsg.status, pvMsg.data?.detail]);
}
const memNoKyc = await call(roleUsers.MEMBER, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('#46: MEMBER manajemen tanpa KYC ditolak menandatangani (403, minta verifikasi)', memNoKyc.status === 403 && /Verifikasi/.test(memNoKyc.data?.detail ?? ''), [memNoKyc.status, memNoKyc.data?.detail]);
const memStudio = await call(roleUsers.MEMBER, 'PATCH', `/v1/studio/artists/${senja}`, { bio: 'Bio dari MEMBER manajemen (uji #46)' });
check('#46: MEMBER manajemen boleh menulis di Studio (200)', memStudio.status === 200, [memStudio.status, memStudio.data?.detail]);
// MEMBER terverifikasi: akun diverifikasi lewat alur Verifikasi akun, lalu diundang & login ulang agar klaim kyc masuk token.
const vEmail = `e2e-sign-verified-${Date.now()}@rave.test`;
const vFirst = await login(vEmail);
await call(vFirst.access_token, 'PATCH', '/v1/me', {
  full_name: 'Anggota Terverifikasi E2E', birth_date: '1996-03-14', gender: 'undisclosed', bio: 'Anggota tim manajemen artis indie untuk uji tanda tangan.',
  socials: ['https://instagram.com/e2e.member'], avatar_url: '/v1/catalog/media/e2e-avatar.jpg', city: 'Bandung', id_number: '3273 0114 0396 0002',
});
const vWa = `0813${String(Date.now()).slice(-8)}`;
const vOtp = await call(vFirst.access_token, 'POST', '/v1/me/contact/otp', { channel: 'whatsapp', destination: vWa });
await call(vFirst.access_token, 'POST', '/v1/me/contact/verify', { channel: 'whatsapp', destination: vWa, code: vOtp.data?.dev_code });
const vReq46 = await call(vFirst.access_token, 'POST', '/v1/me/verification', {});
await call(admin.access_token, 'POST', `/v1/admin/iam/verifications/${vReq46.data?.id}/decision`, { approve: true });
await call(M, 'POST', `/v1/orgs/${mgmtOrgId}/members`, { email: vEmail, role: 'MEMBER' });
const vMember = (await login(vEmail)).access_token;
const otp2 = await call(vMember, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('#46: MEMBER terverifikasi boleh meminta OTP sebagai manajemen', otp2.status === 200 && otp2.data?.party === 'management', [otp2.status, otp2.data?.detail ?? otp2.data?.party]);
const signed = await (async () => {
  await call(vMember, 'POST', `/v1/booking/contracts/${KID}/sign/verify-otp`, { code: otp2.data?.dev_code });
  return call(M, 'GET', `/v1/booking/bookings/${B}`);
})();
check('tanda tangan kedua pihak (SIGNED)', signed.data?.status === 'SIGNED' && signed.data?.contract?.status === 'ACTIVE', [signed.data?.status, signed.data?.contract?.status]);
// ---- PDF final + lembar pengesahan + verifikasi publik (Batch 2, B5) ----
const fin = await until(() => call(P, 'GET', `/v1/booking/contracts/${KID}/preview-url`), (r) => r.data?.kind === 'FINAL', 90000, 1500);
check('PDF final dirender setelah semua pihak menandatangani', fin.data?.kind === 'FINAL' && /^[0-9a-f]{64}$/.test(fin.data?.sha256 ?? '') && fin.data?.final_sha256 === fin.data?.sha256 && fin.data?.draft_sha256 === prev.data?.sha256 && fin.data?.final_pending === false && fin.data?.verify_path === `/verify/${KID}`, fin.data);
if (fin.data?.url) {
  const fpdf = Buffer.from(await (await fetch(BASE + fin.data.url)).arrayBuffer());
  check('unduhan PDF final cocok dengan final_sha256', fpdf.subarray(0, 5).toString() === '%PDF-' && (await import('node:crypto')).createHash('sha256').update(fpdf).digest('hex') === fin.data.final_sha256, fpdf.length);
}
const draftAgain = await call(P, 'GET', `/v1/booking/contracts/${KID}/preview-url?kind=DRAFT`);
check('draf yang ditandatangani tetap bisa diunduh', draftAgain.data?.kind === 'DRAFT' && draftAgain.data?.sha256 === fin.data?.draft_sha256, draftAgain.data?.kind);
const vfyFinal = await call(null, 'GET', `/v1/booking/verify/${KID}`);
check('verifikasi publik menampilkan dokumen FINAL & hash tanda tangan', vfyFinal.data?.document === 'FINAL' && vfyFinal.data?.final_sha256 === fin.data?.final_sha256 && vfyFinal.data?.status === 'ACTIVE' && (vfyFinal.data?.signatures ?? []).every((x: any) => x.signed_sha256 === fin.data?.draft_sha256) && !JSON.stringify(vfyFinal.data).match(/nik|npwp|rekening|bank|\*{4}/i), vfyFinal.data);
const auditLog = await call(M, 'GET', `/v1/booking/contracts/${KID}/audit-log`);
check('audit kontrak mencatat finalize', auditLog.data?.data?.some((x: any) => x.action === 'finalize' && x.data?.final_sha256 === fin.data?.final_sha256), auditLog.data?.data?.map((x: any) => x.action));
const sigAudit = await call(M, 'GET', `/v1/booking/contracts/${KID}/audit-log`);
const acts = (sigAudit.data?.data ?? []).map((r: any) => r.action);
check('audit kontrak mencatat generate, OTP, tanda tangan (IP & UA)', ['generate', 'sign.otp_requested', 'sign.otp_failed', 'sign'].every((a) => acts.includes(a)) && sigAudit.data.data.filter((r: any) => r.action === 'sign').every((r: any) => r.ip_address), acts);
const lateOtp = await call(P, 'POST', `/v1/booking/contracts/${KID}/sign/request-otp`, {});
check('kontrak ACTIVE terkunci (409)', lateOtp.status === 409, lateOtp.status);
const inv = await until(
  () => call(P, 'GET', `/v1/finance/invoices?reference_id=${B}`),
  (r) => r.data?.data?.length >= 2,
);
check('finance menerbitkan invoice DP & pelunasan', inv.data?.data?.length >= 2, inv.data);
const dp = inv.data.data.find((i: any) => i.purpose === 'BOOKING_DP');
const st2 = inv.data.data.find((i: any) => i.purpose === 'BOOKING_SETTLEMENT');
await call(P, 'POST', `/v1/finance/invoices/${dp.id}/simulate-pay`, { method: 'VA' }, true);
const booked = await until(
  () => call(P, 'GET', `/v1/booking/bookings/${B}`),
  (r) => r.data?.status === 'BOOKED',
);
check('DP masuk escrow → BOOKED & kontak dibuka', booked.data?.status === 'BOOKED' && !String(booked.data?.contact?.email).includes('*'), [booked.data?.status, booked.data?.contact]);
await call(P, 'POST', `/v1/finance/invoices/${st2.id}/simulate-pay`, { method: 'VA' }, true);
const secured = await until(
  () => call(P, 'GET', `/v1/booking/bookings/${B}`),
  (r) => r.data?.status === 'BOOKED_AND_SECURED',
);
check('pelunasan → BOOKED_AND_SECURED', secured.data?.status === 'BOOKED_AND_SECURED', secured.data?.status);
const esc = await call(M, 'GET', `/v1/finance/escrow/${B}`);
check('escrow menahan dana', esc.data?.held_amount > 0, esc.data);
await call(P, 'POST', `/v1/booking/bookings/${B}/show-done`);
await call(M, 'POST', `/v1/booking/bookings/${B}/show-done`);
const settled = await until(
  () => call(M, 'GET', `/v1/booking/bookings/${B}`),
  (r) => r.data?.status === 'SETTLED',
  90_000,
);
check('show done → COMPLETED → escrow release → SETTLED', settled.data?.status === 'SETTLED', settled.data?.status);
const wallet = await call(M, 'GET', `/v1/finance/wallets/${SEED.artists[0].orgId}`);
check('wallet artis menerima dana off-air', wallet.data?.balances?.offair > 0, wallet.data?.balances);
const third = await call(P, 'POST', '/v1/booking/inquiries', { ...inqBody, event_name: 'Setelah booked' }, true);
check('tanggal sudah booked → inquiry baru ditolak (409, anti double booking)', third.status === 409, [third.status, third.data]);

console.log('\n▶ DP tidak dibayar → batal & escrow ditutup (finance → booking → finance, outbox nyata)');
{
  const pgUrl = process.env.DATABASE_URL;
  if (!pgUrl) {
    console.log('  ! DATABASE_URL tidak diset — skenario DP kedaluwarsa dilewati (butuh akses DB untuk memajukan jatuh tempo invoice)');
  } else {
    const { default: pg } = await import('pg');
    const db = new pg.Client({ connectionString: pgUrl });
    await db.connect();
    try {
      const d2 = new Date(Date.now() + (330 + Math.floor(Math.random() * 30)) * 86400_000).toISOString().slice(0, 10);
      const i2 = await call(P, 'POST', '/v1/booking/inquiries', { ...inqBody, event_name: 'E2E DP macet', event_date: d2 }, true);
      const B2 = i2.data?.id;
      await call(M, 'POST', `/v1/booking/bookings/${B2}/offers`, { fee: 20_000_000, dp_pct: 50, settlement_days_before: 7 }, true);
      const acc2 = await call(P, 'POST', `/v1/booking/bookings/${B2}/accept`);
      const K2 = acc2.data?.contract?.id;
      // PDF draf harus selesai dirender (ada draft_sha256) sebelum bisa ditandatangani.
      await until(() => call(P, 'GET', `/v1/booking/contracts/${K2}/preview-url`), (r) => r.status === 200, 60_000, 1000);
      const o1 = await call(P, 'POST', `/v1/booking/contracts/${K2}/sign/request-otp`, {});
      const v1 = await call(P, 'POST', `/v1/booking/contracts/${K2}/sign/verify-otp`, { code: o1.data?.dev_code });
      const o2 = await call(M, 'POST', `/v1/booking/contracts/${K2}/sign/request-otp`, {});
      const v2 = await call(M, 'POST', `/v1/booking/contracts/${K2}/sign/verify-otp`, { code: o2.data?.dev_code });
      if (v2.status !== 200) console.log('  ! tanda tangan booking kedua:', JSON.stringify({ o1: [o1.status, o1.data], v1: [v1.status, v1.data], o2: [o2.status, o2.data], v2: [v2.status, v2.data] }).slice(0, 500));
      const inv2 = await until(() => call(P, 'GET', `/v1/finance/invoices?reference_id=${B2}`), (r) => r.data?.data?.length >= 2);
      const dp2 = inv2.data?.data?.find((i: any) => i.purpose === 'BOOKING_DP');
      check('booking kedua SIGNED + invoice DP & pelunasan terbit', !!dp2 && inv2.data.data.length >= 2, [i2.status, acc2.data?.status, inv2.data]);
      const hold0 = (await db.query(`SELECT status FROM finance.escrow_holds WHERE reference_id=$1`, [B2])).rows[0];
      check('escrow dibuka AWAITING_DP sebelum DP', hold0?.status === 'AWAITING_DP', hold0);

      // Majukan jatuh tempo DP (tenggat nyata 72 jam) → job invoice-expiry (finance) berjalan tiap 30 dtk.
      await db.query(`UPDATE finance.invoices SET due_at = now() - interval '1 minute' WHERE reference_id=$1 AND purpose='BOOKING_DP' AND status='PENDING'`, [B2]);
      const cancelled = await until(() => call(P, 'GET', `/v1/booking/bookings/${B2}`), (r) => r.data?.status === 'CANCELLED_BY_PROMOTOR', 90_000, 1500);
      check('finance: DP kedaluwarsa → booking CANCELLED_BY_PROMOTOR (finance.payment.failed → booking)', cancelled.data?.status === 'CANCELLED_BY_PROMOTOR', cancelled.data?.status);
      const bk = (await db.query(`SELECT cancellation FROM booking.bookings WHERE id=$1`, [B2])).rows[0];
      check('booking mencatat alasan & tanpa dana hangus', bk?.cancellation?.reason === 'DP tidak dibayar' && Number(bk?.cancellation?.toArtist) === 0, bk);
      const cal2 = await call(M, 'GET', `/v1/booking/artists/${senja}/calendar?from=${d2}&to=${d2}`);
      check('kalender artis dibebaskan', !(cal2.data?.data ?? []).some((c: any) => c.booking_id === B2), cal2.data?.data);
      // Balik ke finance: booking.cancelled → refundEscrow menutup hold (sebelumnya tertinggal AWAITING_DP selamanya).
      let hold1: any;
      for (let i = 0; i < 40; i++) {
        hold1 = (await db.query(`SELECT status FROM finance.escrow_holds WHERE reference_id=$1`, [B2])).rows[0];
        if (hold1?.status === 'REFUNDED') break;
        await wait(1000);
      }
      check('booking → finance: escrow ditutup REFUNDED (bukan AWAITING_DP selamanya)', hold1?.status === 'REFUNDED', hold1);
      const invs = (await db.query(`SELECT purpose, status FROM finance.invoices WHERE reference_id=$1 ORDER BY purpose`, [B2])).rows;
      check('semua invoice booking tak berlaku (EXPIRED)', invs.length >= 2 && invs.every((i: any) => i.status === 'EXPIRED'), invs);

      // Pembayaran terlambat atas invoice yang sudah EXPIRED: booking tidak hidup lagi & uang tidak tersangkut.
      const late = await call(P, 'POST', `/v1/finance/invoices/${dp2.id}/simulate-pay`, { method: 'VA' }, true);
      await wait(4000);
      const after = await call(P, 'GET', `/v1/booking/bookings/${B2}`);
      const refunds = (await db.query(`SELECT status, amount FROM finance.refunds WHERE invoice_id=$1`, [dp2.id])).rows;
      check('booking tetap batal setelah pembayaran terlambat', after.data?.status === 'CANCELLED_BY_PROMOTOR', after.data?.status);
      check('pembayaran terlambat ditolak ATAU dikembalikan penuh (uang tidak tersangkut)', late.status >= 400 || refunds.length === 1, [late.status, late.data, refunds]);
    } finally {
      await db.end();
    }
  }
}

console.log('\n▶ Notifikasi, admin & rekonsiliasi');
const notif = await call(M, 'GET', '/v1/notifications');
check('manajer menerima notifikasi booking', notif.data?.data?.some((n: any) => n.category === 'booking'), notif.data?.data?.length);
const fanNotif = await call(F, 'GET', '/v1/notifications');
check('fan menerima notifikasi pembayaran tiket', fanNotif.data?.data?.some((n: any) => n.category === 'payment'));
// #69: judul dirender per Accept-Language saat dibaca (template + params tersimpan); tanpa header → Indonesia (perilaku lama).
{
  const withLang = async (lang?: string) => {
    const r = await fetch(BASE + '/v1/notifications?limit=50', { headers: { authorization: `Bearer ${F}`, ...(lang ? { 'accept-language': lang } : {}) } });
    return ((await r.json()) as any)?.data as any[] | undefined;
  };
  const idList = await until(async () => ({ data: await withLang() }), (r) => !!r.data?.some((n: any) => n.title === 'Tiket kamu sudah terbit'), 15000, 1000);
  check('#69 notifikasi tiket tanpa Accept-Language → Indonesia', !!idList.data?.some((n: any) => n.title === 'Tiket kamu sudah terbit'), idList.data?.map((n: any) => n.title));
  const enList = await withLang('en');
  check('#69 Accept-Language: en → judul Inggris, tanpa judul ID', !!enList?.some((n: any) => n.title === 'Your tickets are ready') && !enList?.some((n: any) => n.title === 'Tiket kamu sudah terbit'), enList?.map((n: any) => n.title));
}
const adminNotif = await call(admin.access_token, 'GET', '/v1/notifications');
check('admin TIDAK menerima notifikasi booking artis yang belum diklaim', !adminNotif.data?.data?.some((n: any) => n.category === 'booking'));
const recon = await call(admin.access_token, 'GET', '/v1/admin/finance/reconciliation');
check('ledger seimbang (debit = kredit)', recon.data?.balanced === true && recon.data.total_debit === recon.data.total_credit, recon.data && { b: recon.data.balanced, d: recon.data.total_debit, c: recon.data.total_credit });
const fanAdmin = await call(F, 'GET', '/v1/admin/finance/reconciliation');
check('fan tidak bisa akses back office (403)', fanAdmin.status === 403, fanAdmin.status);
const audit = await call(admin.access_token, 'GET', '/v1/admin/iam/audit-logs');
check('audit log tersedia', audit.status === 200);
// #17: viewer lintas service — semua service terjangkau, entri bertanda `service`, dan IP klien (bukan IP gateway) tercatat.
const auditAll = await call(admin.access_token, 'GET', '/v1/admin/iam/audit-logs/all?limit=200');
check('audit lintas service: 200, tidak ada service tak terjangkau', auditAll.status === 200 && Array.isArray(auditAll.data?.data) && (auditAll.data?.unavailable ?? []).length === 0, [auditAll.status, auditAll.data?.unavailable]);
check('audit lintas service: entri dari >1 service (iam + booking/finance/ticketing/…)', new Set((auditAll.data?.data ?? []).map((l: any) => l.service)).size > 1, [...new Set((auditAll.data?.data ?? []).map((l: any) => l.service))]);
const withIp = (auditAll.data?.data ?? []).filter((l: any) => l.ip);
check('audit: IP klien tercatat, bukan IP internal gateway', withIp.length > 0 && withIp.every((l: any) => !/^(172\.(1[6-9]|2\d|3[01])\.|10\.)/.test(l.ip) || l.ip === '127.0.0.1' || l.ip === '::1'), withIp.slice(0, 3).map((l: any) => l.ip));

console.log('\n▶ Super Admin: pengaturan, storage, backup, event bus');
const sa = await login(SEED.emails.superadmin);
check('super admin: klaim superadmin + admin_role SUPER_ADMIN', sa.user.roles.includes('superadmin') && sa.user.admin_role === 'SUPER_ADMIN', [sa.user.roles, sa.user.admin_role]);
const S = sa.access_token;
const ov = await call(S, 'GET', '/v1/admin/platform/overview');
check('overview: semua service ok + KPI terisi', ov.status === 200 && ov.data.services.every((x: any) => x.ok) && ov.data.kpis.users_total > 0 && ov.data.kpis.artists > 0, ov.data?.services?.filter((x: any) => !x.ok));
const opsPut = await call(admin.access_token, 'PUT', '/v1/admin/platform/settings', { changes: { 'general.announcement': 'x' }, reason: 'uji akses' });
const opsGet = await call(admin.access_token, 'GET', '/v1/admin/platform/settings');
check('area Platform khusus Super Admin: OPS tidak bisa baca maupun ubah (403)', opsPut.status === 403 && opsGet.status === 403, [opsGet.status, opsPut.status]);
const badSet = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'booking.default_dp_pct': 5 }, reason: 'uji validasi' });
check('validasi registri: DP 5% ditolak (400 + errors per kunci)', badSet.status === 400 && badSet.data?.errors?.[0]?.path === 'booking.default_dp_pct', badSet.data);
const maint = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'maintenance.enabled': true }, reason: 'uji pemeliharaan e2e' });
check('aktifkan mode pemeliharaan (versi naik)', maint.status === 200 && maint.data.values['maintenance.enabled'] === true, maint.data);
const blocked = await until(
  () => call(P, 'POST', '/v1/booking/inquiries', { ...inqBody, event_name: 'Saat maintenance' }, true),
  (r) => r.status === 503,
  12_000,
);
check('gateway menolak transaksi saat pemeliharaan (503)', blocked.status === 503 && String(blocked.data?.type).endsWith('/maintenance'), [blocked.status, blocked.data]);
const readOk = await call(F, 'GET', '/v1/catalog/home');
const liveDuringMaint = await call(null, 'GET', '/v1/live/streams?status=live');
const pbDuringMaint = liveDuringMaint.data?.data?.[0] ? await call(null, 'POST', `/v1/live/streams/${liveDuringMaint.data.data[0].id}/playback`) : { status: 200 };
check('menonton live tetap jalan saat pemeliharaan (POST playback tidak diblok)', pbDuringMaint.status === 200, pbDuringMaint.status);
check('baca/streaming tetap jalan saat pemeliharaan', readOk.status === 200, readOk.status);
const cfg = await call(null, 'GET', '/v1/platform/config');
check('config publik memuat status pemeliharaan', cfg.data?.settings?.['maintenance.enabled'] === true, cfg.data);
const reset = await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['maintenance.enabled'], reason: 'selesai uji e2e' });
check('reset ke default', reset.data?.values?.['maintenance.enabled'] === false, reset.data?.values?.['maintenance.enabled']);
await waitGatewayWritable();
const setHist = await call(S, 'GET', '/v1/admin/platform/settings/history?key=maintenance.enabled');
check('riwayat perubahan tercatat', setHist.data?.data?.length >= 2, setHist.data?.data?.length);

console.log('\n▶ S&K berversi: registrasi wajib setuju, setuju ulang saat versi naik (fan tidak digerbang)');
{
  const setTerms = (v: string) => call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'legal.terms_version': v }, reason: 'uji e2e S&K berversi' });
  const ts = await setTerms('1.0');
  check('pengaturan versi S&K aktif diset (1.0)', ts.status === 200, [ts.status, ts.data?.detail]);
  await new Promise((r) => setTimeout(r, 2000)); // propagasi pengaturan (LISTEN/NOTIFY) ke iam
  const nu = `sk-${Date.now()}@rave.test`;
  const o1 = await callOtpClass('POST', '/v1/auth/otp', { channel: 'email', destination: nu });
  const noTerms = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'otp', destination: nu, code: o1.data?.dev_code });
  const wrongTerms = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'otp', destination: nu, code: o1.data?.dev_code, accept_terms_version: '0.9' });
  check('registrasi tanpa/versi S&K salah → 400', noTerms.status === 400 && wrongTerms.status === 400, [noTerms.status, wrongTerms.status]);
  const okTerms = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'otp', destination: nu, code: o1.data?.dev_code, accept_terms_version: '1.0' });
  check('registrasi dengan versi benar → sesi; kode OTP tidak hangus oleh penolakan', okTerms.status === 200 && okTerms.data?.user?.terms_accepted_version === '1.0' && okTerms.data?.user?.terms_reaccept_required === false, [okTerms.status, okTerms.data?.user]);
  const U = okTerms.data?.access_token as string;
  await setTerms('1.1');
  await new Promise((r) => setTimeout(r, 2000));
  const stale = await call(U, 'GET', '/v1/me');
  check('versi naik → /v1/me meminta setuju ulang', stale.data?.terms_reaccept_required === true && stale.data?.terms_version === '1.1', stale.data);
  const wrongAcc = await call(U, 'POST', '/v1/me/terms/accept', { version: '1.0' });
  const acc = await call(U, 'POST', '/v1/me/terms/accept', { version: '1.1' });
  const acc2 = await call(U, 'POST', '/v1/me/terms/accept', { version: '1.1' });
  check('setuju ulang: versi usang 400, versi aktif tercatat, pengulangan idempoten', wrongAcc.status === 400 && acc.status === 200 && acc.data?.recorded === true && acc2.data?.recorded === false && acc.data?.terms_reaccept_required === false, [wrongAcc.status, acc.data, acc2.data]);
  const hist = await call(U, 'GET', '/v1/me/consents/history');
  const termsEv = (hist.data?.data ?? []).filter((e: any) => e.purpose === 'terms').map((e: any) => e.policy_version).sort();
  check('riwayat consent mencatat kedua versi S&K (append-only)', termsEv.length === 2 && termsEv[0] === '1.0' && termsEv[1] === '1.1', hist.data?.data);
  // Keputusan pemilik 2026-12-20 (#115 D): gerbang S&K umum untuk aksi berbayar FAN dihapus — versi diisi & belum setuju → TETAP boleh.
  const gTicket = (ev?.ticket_types ?? []).find((t: any) => t.remaining >= 1 && !(t.sale_starts_at && new Date(t.sale_starts_at) > new Date()) && !/presale/i.test(t.name ?? ''));
  if (gTicket) {
    await setTerms('1.2');
    await new Promise((r) => setTimeout(r, 2000));
    const open = await call(U, 'POST', '/v1/ticketing/orders', { event_id: ev.id, items: [{ ticket_type_id: gTicket.id, quantity: 1 }] }, true);
    check('fan belum setuju S&K terbaru → order tiket TIDAK lagi diblok 403 TERMS_NOT_ACCEPTED', open.data?.code !== 'TERMS_NOT_ACCEPTED', [open.status, open.data]);
    const openPay = await call(U, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'MONTHLY' }, true);
    check('checkout Premium tidak diblok S&K umum', openPay.data?.code !== 'TERMS_NOT_ACCEPTED', [openPay.status, openPay.data]);
  }
  await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['legal.terms_version'], reason: 'selesai uji e2e S&K' });
  await new Promise((r) => setTimeout(r, 1500));
}
console.log('\n▶ S&K Escrow & Layanan Kontrak (#115 D): wajib di transaksi artis–promotor; versi kosong = perilaku lama');
{
  const setEsc = (v: string) => call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'legal.escrow_terms_version': v }, reason: 'uji e2e S&K Escrow' });
  const dEsc = new Date(Date.now() + (400 + Math.floor(Math.random() * 200)) * 86400_000).toISOString().slice(0, 10);
  const body = { ...inqBody, event_name: 'E2E S&K Escrow', event_date: dEsc };
  const es = await setEsc('E1.0');
  check('versi S&K Escrow aktif diset', es.status === 200, [es.status, es.data?.detail]);
  await new Promise((r) => setTimeout(r, 2000)); // propagasi pengaturan ke booking & finance
  const noV = await call(P, 'POST', '/v1/booking/inquiries', body, true);
  check('inquiry tanpa persetujuan S&K Escrow → 422 ESCROW_TERMS_REQUIRED + versi aktif', noV.status === 422 && noV.data?.code === 'ESCROW_TERMS_REQUIRED' && noV.data?.escrow_terms_version === 'E1.0', [noV.status, noV.data]);
  const okV = await call(P, 'POST', '/v1/booking/inquiries', { ...body, accept_escrow_terms_version: 'E1.0' }, true);
  check('inquiry dengan versi benar → 201', okV.status === 201, [okV.status, okV.data]);
  if (okV.data?.id) {
    const offNo = await call(P, 'POST', `/v1/booking/bookings/${okV.data.id}/offers`, { fee: 9_000_000, dp_pct: 50, settlement_days_before: 7 }, true);
    check('penawaran promotor tanpa versi → 422', offNo.status === 422 && offNo.data?.code === 'ESCROW_TERMS_REQUIRED', [offNo.status, offNo.data]);
    const wd2 = await call(P, 'POST', `/v1/booking/bookings/${okV.data.id}/cancel`, { reason: 'Uji e2e S&K Escrow selesai' });
    check('batal sebelum kontrak sah (tanpa dana) tidak digerbang', wd2.status === 200, [wd2.status, wd2.data]);
  }
  await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['legal.escrow_terms_version'], reason: 'selesai uji e2e S&K Escrow' });
  await new Promise((r) => setTimeout(r, 1500));
}
const stor = await call(S, 'GET', '/v1/admin/platform/storage');
check('storage: disk, bucket, ukuran DB per schema', stor.data?.disk?.total_bytes > 0 && ['uploads', 'backups', 'branding'].every((n) => stor.data.buckets.some((b: any) => b.name === n)) && stor.data.database.schemas.some((x: any) => x.schema === 'catalog'), stor.data?.disk);
const scan = await call(S, 'POST', '/v1/admin/platform/storage/buckets/uploads/orphans/scan');
check('pindai file yatim', scan.status === 200 && Array.isArray(scan.data.orphans), scan.data);
const mnt = await call(S, 'POST', '/v1/admin/platform/storage/maintenance', { action: 'prune_idempotency' });
check('maintenance prune_idempotency', mnt.status === 200 && mnt.data.action === 'prune_idempotency', mnt.data);
const bk = await call(S, 'POST', '/v1/admin/platform/backups', { note: 'e2e' }, true);
check('backup dibuat (202 RUNNING)', bk.status === 202 && bk.data.status === 'RUNNING', [bk.status, bk.data]);
const bkDone = await until(
  () => call(S, 'GET', '/v1/admin/platform/backups'),
  (r) => r.data?.data?.find((x: any) => x.id === bk.data.id)?.status !== 'RUNNING',
  60_000,
);
const bkRow = bkDone.data?.data?.find((x: any) => x.id === bk.data.id);
check('backup selesai (pg_dump + gzip + sha256)', bkRow?.status === 'COMPLETED' && bkRow.size_bytes > 0 && bkRow.sha256?.length === 64, bkRow);
if (bkRow?.status === 'COMPLETED') {
  const del = await call(S, 'DELETE', `/v1/admin/platform/backups/${bk.data.id}`);
  check('hapus backup', del.data?.deleted === true, del.data);
}
const busOv = await call(S, 'GET', '/v1/admin/platform/bus');
check('event bus: topik & consumer group', busOv.data?.topics?.length > 0 && busOv.data.consumers.length > 0, busOv.data?.topics?.length);
console.log('\n▶ Super Admin: branding & tema');
async function upload(token: string, slot: string, type: string, body: Buffer) {
  const res = await fetch(`${BASE}/v1/admin/platform/branding?slot=${slot}`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': type }, body: new Uint8Array(body) });
  return { status: res.status, data: await res.json().catch(() => null) };
}
const goodSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="32" r="30" fill="#1ed760"/></svg>');
const evilSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" onload="alert(1)"><script>alert(2)</script></svg>');
const wideSvg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 50"><rect width="200" height="50"/></svg>');
const opsUp = await upload(admin.access_token, 'icon', 'image/svg+xml', goodSvg);
check('admin OPS tidak boleh unggah branding (403)', opsUp.status === 403, opsUp.status);
const evil = await upload(S, 'icon', 'image/svg+xml', evilSvg);
check('SVG berisi skrip/on* ditolak (422)', evil.status === 422, [evil.status, evil.data?.detail]);
const wide = await upload(S, 'icon', 'image/svg+xml', wideSvg);
check('ikon non-persegi ditolak', wide.status === 422, [wide.status, wide.data?.detail]);
const tinyPng = pngSquare(16);
const tiny = await upload(S, 'icon', 'image/png', tinyPng);
check('PNG ikon < 64 px ditolak', tiny.status === 422, [tiny.status, tiny.data?.detail]);
const icon = await upload(S, 'icon', 'image/svg+xml', goodSvg);
check('unggah ikon SVG (201, path bucket branding)', icon.status === 201 && /^\/v1\/platform\/branding\/icon-[0-9a-f]{16}\.svg$/.test(icon.data?.url), icon.data);
const logo = await upload(S, 'logo', 'image/png', pngSquare(128));
check('unggah logo PNG (201)', logo.status === 201 && logo.data?.url?.endsWith('.png') && logo.data.width === 128, logo.data);
const extUrl = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'branding.logo_url': 'https://evil.example/logo.png' }, reason: 'uji url eksternal' });
check('URL logo eksternal ditolak registri (400)', extUrl.status === 400, extUrl.status);
const ghost = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'branding.logo_url': '/v1/platform/branding/logo-0000000000000000.png' }, reason: 'uji file hilang' });
check('path file yang belum diunggah ditolak (400)', ghost.status === 400 && ghost.data?.errors?.[0]?.path === 'branding.logo_url', ghost.data?.errors);
const brandSave = await call(S, 'PUT', '/v1/admin/platform/settings', {
  changes: { 'branding.icon_url': icon.data?.url, 'branding.logo_url': logo.data?.url, 'appearance.dashboard_theme': 'dark', 'appearance.allow_user_theme': false },
  reason: 'uji branding & tema e2e',
});
check('simpan branding + tema gelap terkunci', brandSave.status === 200 && brandSave.data.values['appearance.dashboard_theme'] === 'dark', brandSave.data);
const pubCfg = await call(null, 'GET', '/v1/platform/config');
check('config publik memuat ikon, logo & tema', pubCfg.data?.settings?.['branding.icon_url'] === icon.data?.url && pubCfg.data.settings['appearance.dashboard_theme'] === 'dark' && pubCfg.data.settings['appearance.allow_user_theme'] === false, pubCfg.data?.settings);
const iconFile = await fetch(BASE + icon.data?.url);
check('file ikon publik: image/svg+xml + CSP sandbox + nosniff', iconFile.status === 200 && iconFile.headers.get('content-type') === 'image/svg+xml' && /sandbox/.test(iconFile.headers.get('content-security-policy') ?? '') && iconFile.headers.get('x-content-type-options') === 'nosniff', [iconFile.status, iconFile.headers.get('content-type')]);
const brandFiles = await call(S, 'GET', '/v1/admin/platform/storage/buckets/branding/files');
check('bucket branding: file terpakai ditandai', brandFiles.data?.data?.some((f: any) => f.referenced === true) , brandFiles.data?.data);
const delUsed = await call(S, 'DELETE', `/v1/admin/platform/storage/buckets/branding/files/${icon.data?.url.split('/').pop()}?force=true`);
check('file branding yang dipakai tidak bisa dihapus (409)', delUsed.status === 409, delUsed.status);
const brandReset = await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['branding.icon_url', 'branding.logo_url', 'appearance.dashboard_theme', 'appearance.allow_user_theme'], reason: 'kembalikan branding bawaan' });
check('reset branding & tema ke bawaan', brandReset.data?.values?.['branding.icon_url'] === '' && brandReset.data.values['appearance.dashboard_theme'] === 'light', brandReset.data?.values);
for (const f of [icon, logo]) await call(S, 'DELETE', `/v1/admin/platform/storage/buckets/branding/files/${f.data?.url?.split('/').pop()}`);

const admins = await call(S, 'GET', '/v1/admin/iam/admins');
check('daftar tim admin', admins.data?.data?.some((u: any) => u.admin_role === 'SUPER_ADMIN'), admins.data?.data?.map((u: any) => u.admin_role));
const selfDemote = await call(S, 'PATCH', `/v1/admin/iam/users/${SEED.users.superadmin}`, { admin_role: null, reason: 'uji proteksi' });
check('tidak bisa mencabut Super Admin milik sendiri', selfDemote.status === 403 || selfDemote.status === 409, selfDemote.status);

console.log('\n▶ Telemetri web (#37 tahap 2): ingest mati bawaan, saklar admin, validasi');
const telCfg0 = await call(null, 'GET', '/v1/platform/config');
check(
  'config publik: saklar telemetri web mati bawaan, sampling 10%',
  telCfg0.data?.settings?.['observability.web_rum_enabled'] === false && telCfg0.data.settings['observability.web_errors_enabled'] === false && telCfg0.data.settings['observability.web_rum_sample_percent'] === 10,
  telCfg0.data?.settings,
);
const telEvents = { v: 1, events: [{ t: 'vital', name: 'LCP', value: 1200, route: '/app' }, { t: 'playback', outcome: 'ok', ms: 400 }] };
const telOff = await call(null, 'POST', '/v1/platform/telemetry', telEvents);
check('ingest telemetri saat saklar mati: 204 tanpa memproses', telOff.status === 204, [telOff.status, telOff.data]);
const telOn = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'observability.web_rum_enabled': true, 'observability.web_errors_enabled': true }, reason: 'uji telemetri e2e' });
check('Super Admin menyalakan telemetri web', telOn.status === 200, telOn.data);
const telCfg1 = await call(null, 'GET', '/v1/platform/config');
check('config publik mengikuti saklar (web membaca ini)', telCfg1.data?.settings?.['observability.web_rum_enabled'] === true && telCfg1.data.settings['observability.web_errors_enabled'] === true, telCfg1.data?.settings);
const telAccept = await call(null, 'POST', '/v1/platform/telemetry', { v: 1, events: [...telEvents.events, { t: 'error', source: 'onerror', type: 'TypeError', message: 'x bukan fungsi untuk budi@contoh.id', route: '/app' }] });
check('ingest saat aktif: 204 (anonim, tanpa login)', telAccept.status === 204, [telAccept.status, telAccept.data]);
const telBad = await call(null, 'POST', '/v1/platform/telemetry', { v: 1, events: [{ t: 'vital', name: 'FID', value: 1, route: '/' }] });
check('ingest saat aktif menolak event tak dikenal (400)', telBad.status === 400, [telBad.status, telBad.data]);
const telHuge = await call(null, 'POST', '/v1/platform/telemetry', { v: 1, events: [{ t: 'error', source: 'onerror', type: 'E', message: 'x'.repeat(20000), route: '/' }] });
check('ingest menolak muatan raksasa (413/400, bukan 5xx)', telHuge.status === 413 || telHuge.status === 400, telHuge.status);
const telReset = await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['observability.web_rum_enabled', 'observability.web_errors_enabled'], reason: 'kembalikan bawaan' });
check('reset saklar telemetri ke mati', telReset.data?.values?.['observability.web_rum_enabled'] === false && telReset.data.values['observability.web_errors_enabled'] === false, telReset.data?.values);

console.log('\n▶ Live streaming (RTMP, browser, HLS, chat, akses tiket)');
await wait(6000); // gateway mem-polling pengaturan tiap 5 dtk — pastikan reset mode pemeliharaan di atas sudah terbaca
const FF = createRequire(import.meta.url)('ffmpeg-static') as string;
const RTMP = process.env.LIVE_RTMP ?? 'rtmp://127.0.0.1:1935/live';
/** Publisher ala OBS: sinyal uji H.264/AAC ke RTMP. */
const pushRtmp = (key: string, seconds = 60) =>
  spawn(FF, ['-hide_banner', '-loglevel', 'error', '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=44100',
    '-t', String(seconds), '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '60', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-f', 'flv', `${RTMP}/${key}`], { stdio: 'ignore' });
/** Proses berakhir dalam `ms`? Termasuk yang sudah mati sebelum dipanggil: event 'exit'-nya tidak akan terulang. */
const exited = (p: ReturnType<typeof spawn>, ms: number) =>
  new Promise<boolean>((r) => {
    if (p.exitCode !== null || p.signalCode !== null) return r(true);
    const t = setTimeout(() => r(false), ms);
    p.once('exit', () => (clearTimeout(t), r(true)));
  });
const streamOf = (id: string, token: string | null = null) => call(token, 'GET', `/v1/live/streams/${id}`);

const demoList = await call(null, 'GET', '/v1/live/streams?status=live');
const demo = demoList.data?.data?.find((x: any) => x.is_demo);
check('kanal demo sedang LIVE (sumber demo → RTMP → HLS)', demo?.status === 'LIVE' && demo.ingest === 'demo', demoList.data?.data?.map((x: any) => [x.title, x.status]));
const pb = await call(null, 'POST', `/v1/live/streams/${demo?.id}/playback`);
check('anonim dapat URL HLS bertanda tangan', pb.status === 200 && /index\.m3u8\?token=/.test(pb.data?.hls_url), pb.data);
const m3u8 = await fetch(BASE + pb.data?.hls_url);
const playlist = await m3u8.text();
const segLine = playlist.split('\n').find((l) => l.startsWith('seg'));
check('playlist HLS live: content-type, segmen membawa token', m3u8.headers.get('content-type') === 'application/vnd.apple.mpegurl' && !!segLine?.includes('token='), playlist.slice(0, 200));
const segRes = await fetch(`${BASE}/v1/live/hls/${demo?.id}/${segLine}`);
const segBuf = Buffer.from(await segRes.arrayBuffer());
check('segmen MPEG-TS terunduh (sync byte 0x47)', segRes.status === 200 && segBuf.length > 10_000 && segBuf[0] === 0x47, [segRes.status, segBuf.length]);
const noTok = await fetch(`${BASE}/v1/live/hls/${demo?.id}/index.m3u8?token=1.palsu`);
check('HLS tanpa token valid ditolak (403)', noTok.status === 403, noTok.status);
const hb = await call(F, 'POST', `/v1/live/streams/${demo?.id}/heartbeat`, { viewer_id: crypto.randomUUID() });
await call(null, 'POST', `/v1/live/streams/${demo?.id}/heartbeat`, { viewer_id: crypto.randomUUID() });
// Jumlah penonton & total_views ditulis job tiap 5 dtk (konsisten-akhir, aman multi-replika).
const afterHb = await until(() => streamOf(demo?.id), (r) => r.data?.viewers >= 2 && r.data.total_views >= 2, 15_000);
check('heartbeat menghitung penonton (login + anonim)', hb.data?.viewers >= 1 && afterHb.data?.viewers >= 2 && afterHb.data.total_views >= 2, [hb.data, afterHb.data?.viewers, afterHb.data?.total_views]);
const anonChat = await call(null, 'POST', `/v1/live/streams/${demo?.id}/chat`, { body: 'halo' });
check('chat butuh login (401)', anonChat.status === 401, anonChat.status);
const c1 = await call(F, 'POST', `/v1/live/streams/${demo?.id}/chat`, { body: 'Merinding dengar lagu baru! 🔥' });
const c2 = await call(F, 'POST', `/v1/live/streams/${demo?.id}/chat`, { body: 'spam' });
check('kirim chat (201) + slowmode menolak pesan beruntun (429)', c1.status === 201 && c1.data.mine === true && c2.status === 429, [c1.status, c2.status]);
const chatPoll = await call(null, 'GET', `/v1/live/streams/${demo?.id}/chat`);
check('polling chat memuat pesan', chatPoll.data?.data?.some((m: any) => m.id === c1.data?.id) && chatPoll.data.last_id >= c1.data?.id, chatPoll.data?.last_id);
const modDel = await call(admin.access_token, 'DELETE', `/v1/admin/live/chat/${c1.data?.id}`);
const chatAfter = await call(null, 'GET', `/v1/live/streams/${demo?.id}/chat`);
check('admin menghapus pesan chat (moderasi)', modDel.data?.deleted === true && !chatAfter.data?.data?.some((m: any) => m.id === c1.data?.id), modDel.data);

// Siaran bertiket (seed: event ticketing #1)
const tour = await streamOf(SEED.liveStreams.tourBandung, M);
check('siaran bertiket: non-pemegang tiket → ticket_required', tour.data?.access === 'TICKET' && tour.data.can_watch === false && tour.data.access_reason === 'ticket_required', tour.data && [tour.data.access_reason]);
const tourAnon = await streamOf(SEED.liveStreams.tourBandung);
check('siaran bertiket: anonim → login_required', tourAnon.data?.access_reason === 'login_required', tourAnon.data?.access_reason);
const tourPb = await call(M, 'POST', `/v1/live/streams/${SEED.liveStreams.tourBandung}/playback`);
check('playback bertiket tanpa tiket → 403 ticket-required', tourPb.status === 403 && String(tourPb.data?.type).endsWith('/ticket-required'), [tourPb.status, tourPb.data?.type]);
if (ev?.id === seedId(700, 1)) {
  const fanTour = await streamOf(SEED.liveStreams.tourBandung, F);
  check('pemegang tiket event lolos gating (tinggal menunggu siaran dimulai)', fanTour.data?.access_reason === 'not_live', fanTour.data?.access_reason);
}

// RTMP (OBS) ingest: kunci, LIVE, putus → INTERRUPTED, sambung ulang → LIVE, akhiri → ENDED
const artistTok = (await login(SEED.emails.artist)).access_token;
const fanCreate = await call(F, 'POST', '/v1/live/studio/streams', { org_id: SEED.artists[0].orgId, title: 'Tidak boleh', access: 'PUBLIC' });
check('fan bukan anggota org tidak bisa membuat siaran (403)', fanCreate.status === 403, fanCreate.status);
const created = await call(artistTok, 'POST', '/v1/live/studio/streams', { org_id: SEED.artists[0].orgId, title: 'E2E Soundcheck RTMP', access: 'PUBLIC' });
check('artis membuat siaran → stream key sekali tampil + URL RTMP', created.status === 201 && /^rave_/.test(created.data?.stream_key) && created.data.stream.status === 'SCHEDULED', created.data);
const LS = created.data?.stream?.id as string;
const badPub = pushRtmp('rave_kunci_palsu', 10);
check('RTMP dengan kunci salah ditolak server', await exited(badPub, 8000), 'publisher tidak diputus');
let pub = pushRtmp(created.data?.stream_key, 120);
const live1 = await until(() => streamOf(LS), (r) => r.data?.status === 'LIVE', 20_000);
check('publish RTMP → LIVE (ingest rtmp)', live1.data?.status === 'LIVE' && live1.data.ingest === 'rtmp', live1.data?.status);
const health = await until(() => call(artistTok, 'GET', `/v1/live/studio/streams/${LS}/health`), (r) => r.data?.bitrate_kbps > 0 && r.data.transcoder === 'running', 25_000);
check('health: transcoder running, segmen & bitrate terukur', health.data?.transcoder === 'running' && health.data.bitrate_kbps > 0 && health.data.segment_age_s < 10, health.data);
const rot = await call(artistTok, 'POST', `/v1/live/studio/streams/${LS}/key`);
check('rotasi kunci ditolak saat siaran berjalan (409)', rot.status === 409, rot.status);
const second = pushRtmp(created.data?.stream_key, 10);
check('publisher kedua untuk stream yang sama ditolak', await exited(second, 8000));
pub.kill('SIGKILL');
const intr = await until(() => streamOf(LS), (r) => r.data?.status === 'INTERRUPTED', 20_000);
check('publisher putus → INTERRUPTED (bukan langsung berakhir)', intr.data?.status === 'INTERRUPTED', intr.data?.status);
pub = pushRtmp(created.data?.stream_key, 120);
const back = await until(() => streamOf(LS), (r) => r.data?.status === 'LIVE', 20_000);
check('sambung ulang dalam masa tunggu → LIVE lagi', back.data?.status === 'LIVE', back.data?.status);
// ---- Saweran Saweria (#51): webhook publik lewat gateway → alert TIP_ALERT di chat; idempotensi; tanda tangan; moderasi ----
{
  const ORG = SEED.artists[0].orgId;
  const KEY = 'e2e-saweria-stream-key';
  const cfg = await call(artistTok, 'PUT', '/v1/live/studio/saweria', { org_id: ORG, donation_url: 'https://saweria.co/e2e-senja', stream_key: KEY, min_amount_idr: 5000 });
  check('Saweria: artis menyimpan tautan + kunci → URL webhook dibuat', cfg.status === 200 && /\/v1\/webhooks\/saweria\/[\w-]{32}$/.test(cfg.data?.webhook_url ?? ''), cfg.data);
  const fanCfg = await call(F, 'PUT', '/v1/live/studio/saweria', { org_id: ORG, donation_url: 'https://saweria.co/x', stream_key: KEY });
  check('Saweria: bukan anggota org → 403', fanCfg.status === 403, fanCfg.status);
  const wh = new URL(cfg.data.webhook_url).pathname;
  const mk = (id: string, amount: number, message: string) => ({ version: '2022.01', id, amount_raw: amount, donator_name: 'Budi E2E', donator_email: 'budi@example.com', message });
  const post = (body: any, sig: string | null) =>
    fetch(BASE + wh, { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'saweria-callback-signature': sig } : {}) }, body: JSON.stringify(body) });
  const tx1 = mk('e2e-tx-1', 50_000, 'Semangat manggungnya!');
  check('Saweria: tanda tangan salah ditolak (401)', (await post(tx1, 'deadbeef')).status === 401);
  const ok1 = await post(tx1, saweriaSignatureOf(tx1, KEY));
  check('Saweria: webhook bertanda tangan sah → 200', ok1.status === 200, ok1.status);
  const dup = await (await post(tx1, saweriaSignatureOf(tx1, KEY))).json();
  check('Saweria: webhook ganda tidak menggandakan alert (idempotensi)', dup.duplicate === true, dup);
  const small = mk('e2e-tx-small', 1_000, 'receh');
  const sm = await (await post(small, saweriaSignatureOf(small, KEY))).json();
  check('Saweria: di bawah ambang minimal diabaikan', sm.ignored === 'below_min', sm);
  const bad = mk('e2e-tx-judi', 20_000, 'main slot gacor di https://judi.example');
  await post(bad, saweriaSignatureOf(bad, KEY));
  const chat = await call(null, 'GET', `/v1/live/streams/${LS}/chat`);
  const tips = (chat.data?.data ?? []).filter((m: any) => m.type === 'TIP_ALERT');
  check('Saweria: alert tampil di chat (nama, nominal) & pesan berisi tautan/judi disensor', tips.length === 2 && tips[0].tip?.amount_idr === 50000 && tips[1].body === '[Pesan disensor moderator]' && tips[1].tip?.amount_idr === 20000, tips);
  const det = await streamOf(LS);
  check('Saweria: detail siaran memuat tautan sawer untuk penonton', det.data?.tip?.donation_url === 'https://saweria.co/e2e-senja', det.data?.tip);
  const del = await call(admin.access_token, 'DELETE', `/v1/admin/live/chat/${tips[1].id}`);
  check('Saweria: moderator dapat menghapus alert TIP_ALERT', del.status === 200 || del.status === 204, del.status);
  const tsum = await call(artistTok, 'GET', `/v1/live/studio/streams/${LS}/tips`);
  check('Saweria: ringkasan siaran (jumlah, total) + tautan overlay', tsum.data?.tips === 1 && tsum.data?.total_idr === 50000 && /\/live\/overlay\//.test(tsum.data?.overlay_url ?? ''), tsum.data);
  const ovTok = new URL(tsum.data.overlay_url).searchParams.get('token');
  const ov1 = await call(null, 'GET', `/v1/live/overlay/${LS}/alerts?token=${ovTok}`);
  const ovBad = await call(null, 'GET', `/v1/live/overlay/${LS}/alerts?token=salah`);
  check('Saweria: overlay OBS — token benar 200 (hanya penanda), salah 403', ov1.status === 200 && ov1.data?.data?.length === 0 && ovBad.status === 403, [ov1.status, ovBad.status]);
}
const pubAlive = pub.exitCode === null && pub.signalCode === null; // tanpa ini, publisher yang mati sendiri tampak seperti diputus server
const endRes = await call(artistTok, 'POST', `/v1/live/studio/streams/${LS}/end`);
check('akhiri siaran → ENDED (ended_by_host)', endRes.data?.status === 'ENDED' && endRes.data.ended_reason === 'ended_by_host', endRes.data?.status);
check('publisher diputus saat siaran diakhiri', pubAlive && (await exited(pub, 10_000)), { pubAlive });
const pbEnded = await call(null, 'POST', `/v1/live/streams/${LS}/playback`);
check('playback siaran berakhir → 409 not-live', pbEnded.status === 409, pbEnded.status);
const again = pushRtmp(created.data?.stream_key, 10);
check('kunci siaran yang sudah berakhir tidak bisa dipakai lagi', await exited(again, 8000));

// Ingest browser: potongan WebM (MediaRecorder) berurutan lewat HTTP
const created2 = await call(artistTok, 'POST', '/v1/live/studio/streams', { org_id: SEED.artists[0].orgId, title: 'E2E Siaran dari Browser', access: 'PUBLIC' });
const BS = created2.data?.stream?.id as string;
const webm = await new Promise<Buffer>((res, rej) => {
  const p = spawn(FF, ['-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=330', '-t', '12',
    '-c:v', 'libvpx', '-deadline', 'realtime', '-b:v', '800k', '-c:a', 'libopus', '-f', 'webm', 'pipe:1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  const parts: Buffer[] = [];
  p.stdout!.on('data', (d) => parts.push(d));
  p.on('exit', (c) => (c === 0 ? res(Buffer.concat(parts)) : rej(new Error('webm gagal'))));
});
const ing = await call(artistTok, 'POST', `/v1/live/studio/streams/${BS}/ingest/start`, { mime: 'video/webm;codecs=vp8,opus' });
check('mulai ingest browser', ing.status === 200 && !!ing.data?.session_id, ing.data);
const putChunk = (seq: number, buf: Buffer) =>
  fetch(`${BASE}/v1/live/studio/streams/${BS}/ingest/${ing.data?.session_id}/chunks/${seq}`, { method: 'PUT', headers: { authorization: `Bearer ${artistTok}`, 'content-type': 'video/webm' }, body: new Uint8Array(buf) }).then(async (r) => ({ status: r.status, data: await r.json().catch(() => null) }));
const CH = 24;
const size = Math.ceil(webm.length / CH);
const chunks = Array.from({ length: CH }, (_, i) => webm.subarray(i * size, (i + 1) * size));
let okChunks = 0;
// Potongan 3 dikirim sebelum 2 (jaringan tak berurutan) + potongan 1 diulang (retry) — server harus tetap merakit berurutan.
const chunkOrder = [0, 1, 1, 3, 2, ...Array.from({ length: CH - 4 }, (_, i) => i + 4)];
for (const seq of chunkOrder) {
  const r = await putChunk(seq, chunks[seq]);
  if (r.status === 200) okChunks++;
  await wait(400);
}
check('potongan WebM diterima (termasuk duplikat & tak berurutan)', okChunks === chunkOrder.length, okChunks);
const bLive = await until(() => call(artistTok, 'GET', `/v1/live/studio/streams/${BS}/health`), (r) => r.data?.status === 'LIVE' && r.data.last_segment_at, 20_000);
check('ingest browser → LIVE + segmen HLS (VP8/Opus → H.264/AAC)', bLive.data?.status === 'LIVE' && !!bLive.data.last_segment_at, bLive.data);
const bPb = await call(null, 'POST', `/v1/live/streams/${BS}/playback`);
const bList = await fetch(BASE + bPb.data?.hls_url).then((r) => r.text());
check('siaran browser dapat diputar (playlist berisi segmen)', /seg\d+\.ts\?token=/.test(bList), bList.slice(0, 120));
await call(artistTok, 'POST', `/v1/live/studio/streams/${BS}/ingest/${ing.data?.session_id}/stop`);
const bIntr = await until(() => streamOf(BS), (r) => r.data?.status === 'INTERRUPTED', 10_000);
check('stop ingest browser → INTERRUPTED', bIntr.data?.status === 'INTERRUPTED', bIntr.data?.status);
const modStop = await call(admin.access_token, 'POST', `/v1/admin/live/streams/${BS}/stop`, { reason: 'uji moderasi e2e' });
check('admin menghentikan siaran (moderasi)', modStop.data?.status === 'ENDED' && String(modStop.data.ended_reason).startsWith('moderation'), modStop.data?.ended_reason);
for (const id of [LS, BS]) await call(artistTok, 'DELETE', `/v1/live/studio/streams/${id}`);
const ovLive = await call(S, 'GET', '/v1/admin/platform/overview');
check('dasbor Super Admin: service live sehat + KPI siaran', ovLive.data?.services?.some((x: any) => x.name === 'live' && x.ok) && ovLive.data.kpis.streams_live >= 1, ovLive.data?.kpis?.streams_live);

console.log('\n▶ Editor playlist editorial (Back Office, izin library.curate)');
{
  const SA = sa.access_token;
  const feat = await call(null, 'GET', '/v1/library/playlists/featured');
  const src = await call(null, 'GET', `/v1/library/playlists/${feat.data?.data?.[0]?.id}`);
  const trackIds: string[] = (src.data?.items ?? []).slice(0, 3).map((i: any) => i.track.id);
  check('fan tidak bisa membuka editor (403)', (await call(fan.access_token, 'GET', '/v1/admin/library/playlists')).status === 403);
  const cr = await call(SA, 'POST', '/v1/admin/library/playlists', { title: 'Uji Editorial', description: 'dibuat e2e', tags: ['uji-e2e'] });
  const PID = cr.data?.id;
  check('buat playlist editorial → draf, urutan terakhir, tag tersimpan', cr.status === 201 && cr.data?.published === false && cr.data?.tags?.[0] === 'uji-e2e' && cr.data?.track_count === 0, cr.data);
  const hidden = await call(null, 'GET', '/v1/library/playlists/featured');
  const anonDraft = await call(null, 'GET', `/v1/library/playlists/${PID}`);
  check('draf tidak tampil di beranda & tidak bisa dibuka publik', !hidden.data?.data?.some((p: any) => p.id === PID) && anonDraft.status === 404, anonDraft.status);
  const add = await call(SA, 'POST', `/v1/admin/library/playlists/${PID}/items`, { track_ids: trackIds });
  const dup = await call(SA, 'POST', `/v1/admin/library/playlists/${PID}/items`, { track_ids: [trackIds[0]] });
  const bad = await call(SA, 'POST', `/v1/admin/library/playlists/${PID}/items`, { track_ids: ['00000000-0000-7000-8000-000000000000'] });
  check('tambah lagu sekaligus; duplikat dilewati; lagu tak dikenal 422', add.status === 201 && add.data?.added?.length === trackIds.length && dup.data?.added?.length === 0 && dup.data?.skipped_duplicates === 1 && bad.status === 422, [add.data?.added?.length, dup.data, bad.status]);
  const fanAdd = await call(fan.access_token, 'POST', `/v1/library/playlists/${PID}/items`, { track_id: trackIds[0] });
  check('fan tidak bisa mengubah lagu playlist editorial (403)', fanAdd.status === 403, fanAdd.status);
  const last = add.data?.added?.at(-1)?.item_id;
  const mv = await call(SA, 'POST', `/v1/library/playlists/${PID}/items/${last}/move`, { after_item_id: null });
  const det = await call(SA, 'GET', `/v1/admin/library/playlists/${PID}`);
  check('kurator memindah lagu lewat endpoint playlist biasa', mv.status === 200 && det.data?.items?.[0]?.item_id === last, det.data?.items?.map((i: any) => i.item_id));
  const pub = await call(SA, 'PATCH', `/v1/admin/library/playlists/${PID}`, { published: true, title: 'Uji Editorial Tayang', cover_url: 'http://bukan-https.example/x.jpg' });
  check('sampul non-https ditolak (400)', pub.status === 400, pub.status);
  const pub2 = await call(SA, 'PATCH', `/v1/admin/library/playlists/${PID}`, { published: true, title: 'Uji Editorial Tayang' });
  const shown = await call(null, 'GET', '/v1/library/playlists/featured');
  check('tayang → muncul di beranda dengan judul baru & sampul otomatis', pub2.data?.published === true && shown.data?.data?.some((p: any) => p.id === PID && p.title === 'Uji Editorial Tayang' && !!p.cover_url), pub2.data);
  const ord = await call(SA, 'PUT', '/v1/admin/library/playlists/order', { ids: [PID] });
  const home = await call(null, 'GET', '/v1/library/playlists/featured');
  check('urutan tampil: playlist dipindah ke posisi pertama beranda', ord.status === 200 && home.data?.data?.[0]?.id === PID, home.data?.data?.map((p: any) => p.title).slice(0, 3));
  const aud = await call(SA, 'GET', `/v1/admin/library/playlists`);
  check('daftar admin memuat draf & tayang', aud.data?.data?.some((p: any) => p.id === PID && p.published), aud.status);
  const del = await call(SA, 'DELETE', `/v1/admin/library/playlists/${PID}`);
  const gone = await call(SA, 'GET', `/v1/admin/library/playlists/${PID}`);
  check('hapus playlist editorial', del.data?.ok === true && gone.status === 404, gone.status);
  // Kembalikan urutan awal beranda.
  if (feat.data?.data?.length) await call(SA, 'PUT', '/v1/admin/library/playlists/order', { ids: feat.data.data.map((p: any) => p.id) });
}

console.log('\n▶ Podcaster: acara & episode kreator, embed iframe, moderasi, pengaturan Upload/Live');
{
  const SA = sa.access_token;
  const ART = artistTok;
  const ORG = SEED.artists[0].orgId;
  const setS = (changes: Record<string, unknown>, reason: string) => call(SA, 'PUT', '/v1/admin/platform/settings', { changes, reason });
  const pol = await call(ART, 'GET', `/v1/studio/podcasts?org_id=${ORG}`);
  check('Studio podcast: org artis eligible + kebijakan dikirim', pol.status === 200 && pol.data?.eligible === true && pol.data?.policy?.require_review === true, pol.data);
  check('fan tanpa org tidak bisa membuat acara (403)', (await call(fan.access_token, 'POST', '/v1/studio/podcasts', { org_id: ORG, title: 'Bukan Milikku', publisher: 'Fan', category: 'Musik' })).status === 403);
  const sh = await call(ART, 'POST', '/v1/studio/podcasts', { org_id: ORG, kind: 'PODCAST', title: 'Obrolan Studio E2E', publisher: 'Senja Kolektif', category: 'Musik', description: 'uji e2e' });
  const SHOW = sh.data?.id;
  check('buat acara podcast', sh.status === 201 && sh.data?.status === 'ACTIVE' && sh.data?.episode_count === 0, sh.data);
  const pub0 = await call(null, 'GET', `/v1/catalog/shows/${SHOW}`);
  check('acara tanpa episode tayang belum tampil publik (404)', pub0.status === 404, pub0.status);
  // Embed: kode iframe Spotify → hanya src kanonik yang disimpan.
  const prev = await call(ART, 'POST', '/v1/studio/podcasts/embed/preview', { embed_code: '<iframe src="https://open.spotify.com/embed/episode/4rOoJ6Egrf8K2IrywzwOMk?utm_source=generator" onload="alert(1)"></iframe>' });
  check('pratinjau embed Spotify → URL kanonik', prev.data?.provider === 'spotify' && prev.data?.src === 'https://open.spotify.com/embed/episode/4rOoJ6Egrf8K2IrywzwOMk', prev.data);
  const evil = await call(ART, 'POST', `/v1/studio/podcasts/${SHOW}/episodes`, { title: 'Embed jahat', source: 'embed', embed_code: '<iframe src="https://evil.example/x"></iframe>', publish: true });
  check('embed domain asing ditolak (422)', evil.status === 422, evil.status);
  const premEmbed = await call(ART, 'POST', `/v1/studio/podcasts/${SHOW}/episodes`, { title: 'Embed premium', source: 'embed', embed_code: 'https://youtu.be/dQw4w9WgXcQ', is_premium: true });
  check('episode embed tidak bisa Premium (422)', premEmbed.status === 422, premEmbed.status);
  const ep1 = await call(ART, 'POST', `/v1/studio/podcasts/${SHOW}/episodes`, { title: 'Ep 1 — embed Spotify', source: 'embed', embed_code: 'https://open.spotify.com/episode/4rOoJ6Egrf8K2IrywzwOMk?si=x', publish: true });
  check('episode embed diterbitkan → PENDING (tinjauan wajib)', ep1.status === 201 && ep1.data?.status === 'PENDING' && ep1.data?.embed?.src === 'https://open.spotify.com/embed/episode/4rOoJ6Egrf8K2IrywzwOMk', ep1.data);
  // Upload audio episode: MP3 22 kHz mono (bukan standar master lagu) diterima untuk purpose podcast, tanpa transcoding.
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const FF = createRequire(import.meta.url)('ffmpeg-static') as string;
  let EP2: string | undefined;
  try {
    const mp3Path = `${tmpdir()}/rave-e2e-ep-${process.pid}.mp3`;
    execFileSync(FF, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=330:sample_rate=22050:duration=3', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '64k', mp3Path]);
    const mp3 = readFileSync(mp3Path);
    rmSync(mp3Path, { force: true });
    const relUp = await call(ART, 'POST', '/v1/studio/uploads', { kind: 'audio', filename: 'rel.mp3', content_type: 'audio/mpeg', size: mp3.length });
    const relPut = await fetch(BASE + relUp.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${ART}`, 'content-type': 'audio/mpeg' }, body: new Uint8Array(mp3) });
    check('MP3 22 kHz ditolak sebagai master lagu (standar rilis)', relPut.status === 422, relPut.status);
    const pu = await call(ART, 'POST', '/v1/studio/uploads', { kind: 'audio', purpose: 'podcast', filename: 'ep2.mp3', content_type: 'audio/mpeg', size: mp3.length });
    const pput = await fetch(BASE + pu.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${ART}`, 'content-type': 'audio/mpeg' }, body: new Uint8Array(mp3) });
    const pj: any = await pput.json();
    check('audio episode MP3 22 kHz diterima (purpose podcast) tanpa transcoding', pput.status === 200 && pj.transcode_status === 'none', [pput.status, pj]);
    const ep2 = await call(ART, 'POST', `/v1/studio/podcasts/${SHOW}/episodes`, { title: 'Ep 2 — unggahan', source: 'upload', audio_url: pj.public_url, is_premium: false });
    EP2 = ep2.data?.id;
    check('episode unggahan disimpan sebagai draf + durasi dari probe', ep2.status === 201 && ep2.data?.status === 'DRAFT' && ep2.data?.duration_ms >= 2500, ep2.data);
  } catch (e) {
    check('ffmpeg tersedia untuk uji audio episode', false, String(e));
  }
  const stolen = await call(ART, 'POST', `/v1/studio/podcasts/${SHOW}/episodes`, { title: 'Audio orang lain', source: 'upload', audio_url: '/v1/catalog/media/bukan-milik.mp3' });
  check('audio yang bukan unggahan podcast milik user ditolak (422)', stolen.status === 422, stolen.status);
  // Moderasi Back Office.
  const q1 = await call(SA, 'GET', '/v1/admin/podcasts/episodes?status=PENDING');
  check('antrean moderasi memuat episode PENDING', q1.status === 200 && q1.data?.data?.some((x: any) => x.id === ep1.data?.id) && q1.data.pending >= 1, q1.data?.pending);
  check('fan tidak bisa membuka moderasi (403)', (await call(fan.access_token, 'GET', '/v1/admin/podcasts/episodes')).status === 403);
  const rejNoReason = await call(SA, 'POST', `/v1/admin/podcasts/episodes/${ep1.data?.id}/decision`, { action: 'reject' });
  check('tolak tanpa alasan → 400', rejNoReason.status === 400, rejNoReason.status);
  const appr = await call(SA, 'POST', `/v1/admin/podcasts/episodes/${ep1.data?.id}/decision`, { action: 'approve' });
  check('setujui episode → PUBLISHED', appr.data?.status === 'PUBLISHED', appr.data);
  const pub1 = await call(null, 'GET', `/v1/catalog/shows/${SHOW}`);
  check('acara tampil publik hanya dengan episode tayang + data embed', pub1.status === 200 && pub1.data?.episodes?.length === 1 && pub1.data.episodes[0].source === 'embed' && pub1.data.episodes[0].embed?.provider === 'spotify', pub1.data?.episodes);
  const ps = await call(fan.access_token, 'POST', '/v1/playback/sessions', { episode_id: ep1.data?.id, quality: 'auto' });
  check('episode embed tidak diputar lewat pemutar RAVE (404)', ps.status === 404, ps.status);
  if (EP2) {
    const draftPlay = await call(fan.access_token, 'POST', '/v1/playback/sessions', { episode_id: EP2, quality: 'auto' });
    check('episode draf tidak bisa diputar publik (404)', draftPlay.status === 404, draftPlay.status);
    // Tinjauan dimatikan → terbit langsung tayang dan bisa diputar.
    await setS({ 'podcast.require_review': false }, 'uji e2e podcast tanpa tinjauan');
    await new Promise((r) => setTimeout(r, 2000));
    const go = await call(ART, 'PATCH', `/v1/studio/podcasts/${SHOW}/episodes/${EP2}`, { publish: true });
    check('tanpa tinjauan: terbitkan → langsung PUBLISHED', go.data?.status === 'PUBLISHED', go.data);
    const play = await call(fan.access_token, 'POST', '/v1/playback/sessions', { episode_id: EP2, quality: 'auto' });
    check('episode unggahan tayang bisa diputar', play.status === 201 && !!play.data?.stream_url, [play.status, play.data?.detail]);
    await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['podcast.require_review'], reason: 'selesai uji e2e podcast' });
  }
  const hide = await call(SA, 'POST', `/v1/admin/podcasts/shows/${SHOW}/visibility`, { hidden: true, reason: 'uji e2e sembunyikan acara' });
  const gone = await call(null, 'GET', `/v1/catalog/shows/${SHOW}`);
  const blockedEp = await call(ART, 'POST', `/v1/studio/podcasts/${SHOW}/episodes`, { title: 'Setelah disembunyikan', source: 'embed', embed_code: 'https://youtu.be/dQw4w9WgXcQ' });
  check('acara disembunyikan moderator → hilang dari publik & episode baru ditolak (409)', hide.data?.status === 'HIDDEN' && gone.status === 404 && blockedEp.status === 409, [hide.data?.status, gone.status, blockedEp.status]);
  // Pengaturan: embed dimatikan & batas acara per akun.
  await setS({ 'podcast.embed_enabled': false, 'podcast.max_shows_per_org': 1 }, 'uji e2e kebijakan podcaster');
  await new Promise((r) => setTimeout(r, 2000));
  const noEmbed = await call(ART, 'POST', '/v1/studio/podcasts/embed/preview', { embed_code: 'https://youtu.be/dQw4w9WgXcQ' });
  const second = await call(ART, 'POST', '/v1/studio/podcasts', { org_id: ORG, title: 'Acara kedua', publisher: 'Senja Kolektif', category: 'Musik' });
  check('pengaturan: embed mati (403) & batas 1 acara per akun (422)', noEmbed.status === 403 && second.status === 422, [noEmbed.status, second.status]);
  await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['podcast.embed_enabled', 'podcast.max_shows_per_org'], reason: 'selesai uji e2e podcaster' });
  const del = await call(ART, 'DELETE', `/v1/studio/podcasts/${SHOW}`);
  check('hapus acara beserta episodenya', del.data?.ok === true, del.data);
  // Upload: batas harian per pengguna; Live: jenis akun & siaran bertiket.
  await setS({ 'upload.daily_limit': 1, 'live.ticketed_enabled': false, 'live.allowed_org_types': ['PROMOTOR'] }, 'uji e2e upload & live');
  await new Promise((r) => setTimeout(r, 2000));
  const lim = await call(ART, 'POST', '/v1/studio/uploads', { kind: 'artwork', filename: 'x.png', content_type: 'image/png', size: 1000 });
  check('pengaturan Upload: batas upload harian → 429', lim.status === 429, [lim.status, lim.data?.detail]);
  const liveNo = await call(ART, 'POST', '/v1/live/studio/streams', { org_id: ORG, title: 'Siaran ditolak' });
  check('pengaturan Live: jenis akun tidak diizinkan → 403', liveNo.status === 403, [liveNo.status, liveNo.data?.detail]);
  await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['upload.daily_limit', 'live.ticketed_enabled', 'live.allowed_org_types'], reason: 'selesai uji e2e upload & live' });
}

console.log('\n▶ Iklan: kebijakan penayangan tier Gratis');
// Anonim: satu iklan setelah pratinjau 30 dtk (ads.anonymous_enabled, default aktif; promosi RAVE mengisi slot kosong).
const adAnon = await call(null, 'POST', '/v1/ads/break', { placement: 'between_tracks' });
check('iklan: anonim mendapat satu iklan setelah pratinjau', ['serve', 'no_fill'].includes(adAnon.data?.outcome) && adAnon.data.ads.length <= 1, adAnon.data);
if (adAnon.data?.ads?.[0]) {
  const ev = await call(null, 'POST', `/v1/ads/impressions/${adAnon.data.ads[0].impression_id}/events`, { event: 'start' });
  check('iklan: impresi anonim dilaporkan tanpa login', ev.status === 200 && ev.data?.ok === true, [ev.status, ev.data]);
  const evOther = await call(F, 'POST', `/v1/ads/impressions/${adAnon.data.ads[0].impression_id}/events`, { event: 'click' });
  check('iklan: akun lain tidak bisa melaporkan impresi anonim (404)', evOther.status === 404, evOther.status);
}
await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'ads.anonymous_enabled': false }, reason: 'uji e2e iklan anonim mati' });
await new Promise((r) => setTimeout(r, 2000));
const adAnonOff = await call(null, 'POST', '/v1/ads/break', { placement: 'between_tracks' });
check('iklan: iklan anonim dimatikan → tanpa iklan', adAnonOff.data?.outcome === 'anonymous' && adAnonOff.data.ads.length === 0, adAnonOff.data);
await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['ads.anonymous_enabled'], reason: 'selesai uji e2e iklan anonim' });
const adPrem = await call(admin.access_token, 'POST', '/v1/admin/ads/simulate', { premium: true });
check('iklan: simulator — Premium selalu bebas iklan', adPrem.data?.outcome === 'premium', adPrem.data);
const adEvery = await call(admin.access_token, 'POST', '/v1/admin/ads/simulate', { streams_today: 1, streams_since_break: 1, minutes_since_break: 0 });
check('iklan: default tier Gratis — iklan setelah setiap lagu selesai (tanpa masa bebas/jeda waktu)', adEvery.data?.outcome === 'serve' && adEvery.data.slots === 1, adEvery.data);
const adFirst = await call(admin.access_token, 'POST', '/v1/admin/ads/simulate', { streams_today: 1, streams_since_break: 0, minutes_since_break: 0 });
check('iklan: belum ada lagu selesai sejak jeda → tanpa iklan', adFirst.data?.outcome === 'too_few_streams', adFirst.data);
const adServe = await call(admin.access_token, 'POST', '/v1/admin/ads/simulate', { streams_today: 10, streams_since_break: 5, minutes_since_break: 30, genres: ['indie-pop'] });
check('iklan: simulator — tayang bila syarat terpenuhi', adServe.data?.outcome === 'serve' && adServe.data.slots >= 1, adServe.data);
const adBad = await call(admin.access_token, 'POST', '/v1/admin/ads/campaigns', { advertiser: 'E2E', name: 'Uji judi', category: 'gambling', type: 'display', title: 'Uji kategori', duration_s: 10 });
check('iklan: kategori terlarang ditolak (422)', adBad.status === 422, adBad.status);
const adNew = await call(admin.access_token, 'POST', '/v1/admin/ads/campaigns', { advertiser: 'E2E', name: 'Uji alur tinjauan', category: 'education', type: 'display', title: 'Kelas produksi musik', duration_s: 10, click_url: 'https://example.com', submit: true });
check('iklan: kampanye valid diajukan', adNew.status === 201 && adNew.data.status === 'PENDING_REVIEW', adNew.data);
const adSelf = await call(admin.access_token, 'POST', `/v1/admin/ads/campaigns/${adNew.data?.id}/review`, { approve: true });
check('iklan: pembuat tidak boleh meninjau sendiri (403)', adSelf.status === 403, adSelf.status);
const adRej = await call(S, 'POST', `/v1/admin/ads/campaigns/${adNew.data?.id}/review`, { approve: false, note: 'Uji e2e' });
check('iklan: Super Admin menolak dengan alasan', adRej.data?.status === 'REJECTED', adRej.data?.status);
const adDel = await call(admin.access_token, 'DELETE', `/v1/admin/ads/campaigns/${adNew.data?.id}`);
check('iklan: kampanye ditolak tanpa impresi dapat dihapus', adDel.data?.deleted === true, adDel.data);
const adOv = await call(admin.access_token, 'GET', '/v1/admin/ads/overview?days=7');
check('iklan: ringkasan & matriks kategori', !!adOv.data?.kpis && adOv.data.policy.categories.some((c: any) => c.key === 'gambling' && c.blocked), adOv.data?.kpis);
const adPremReal = await call(P2, 'POST', '/v1/ads/break', { placement: 'between_tracks' });
check('iklan: pelanggan Premium (token asli) tidak pernah diberi iklan', adPremReal.data?.outcome === 'premium' && adPremReal.data.ads.length === 0, adPremReal.data);
{
  // Audio iklan diunggah dari komputer (purpose 'ad'): izin ads.manage, berkas lossy ringan, publik tanpa tanda tangan.
  const { execFileSync } = await import('node:child_process');
  const { readFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const FFM = createRequire(import.meta.url)('ffmpeg-static') as string;
  const mp3Path = `${tmpdir()}/rave-e2e-ad-${process.pid}.mp3`;
  execFileSync(FFM, ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=44100:duration=5', '-c:a', 'libmp3lame', '-b:a', '128k', mp3Path]);
  const mp3 = readFileSync(mp3Path);
  rmSync(mp3Path, { force: true });
  const fanAd = await call(F, 'POST', '/v1/studio/uploads', { kind: 'audio', purpose: 'ad', filename: 'iklan.mp3', content_type: 'audio/mpeg', size: mp3.length });
  check('iklan: unggah audio iklan tanpa izin ads.manage → 403', fanAd.status === 403, fanAd.status);
  const wavAd = await call(admin.access_token, 'POST', '/v1/studio/uploads', { kind: 'audio', purpose: 'ad', filename: 'iklan.wav', content_type: 'audio/wav', size: 1000 });
  check('iklan: audio iklan WAV (master) ditolak → 422', wavAd.status === 422, [wavAd.status, wavAd.data?.detail]);
  const adUp = await call(admin.access_token, 'POST', '/v1/studio/uploads', { kind: 'audio', purpose: 'ad', filename: 'iklan.mp3', content_type: 'audio/mpeg', size: mp3.length });
  const adPut = await fetch(BASE + adUp.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${admin.access_token}`, 'content-type': 'audio/mpeg' }, body: new Uint8Array(mp3) });
  const adPutJ = await adPut.json();
  check('iklan: unggah audio MP3 dari komputer (tanpa transcoding)', adPut.status === 200 && adPutJ.transcode_status === 'none' && /\.ad\.mp3$/.test(adPutJ.public_url ?? ''), adPutJ);
  const adMedia = await fetch(BASE + adPutJ.public_url);
  check('iklan: audio iklan unggahan publik (tanpa URL bertanda tangan)', adMedia.status === 200 && adMedia.headers.get('content-type') === 'audio/mpeg', adMedia.status);
  await adMedia.arrayBuffer().catch(() => {});
  const adAudio = await call(admin.access_token, 'POST', '/v1/admin/ads/campaigns', { advertiser: 'E2E', name: 'Uji audio unggahan', category: 'education', type: 'audio', title: 'Spot audio unggahan', audio_url: adPutJ.public_url, duration_s: 5 });
  check('iklan: kampanye audio memakai berkas unggahan (bukan HTTPS) diterima', adAudio.status === 201 && adAudio.data.audio_url === adPutJ.public_url, [adAudio.status, adAudio.data]);
  if (adAudio.data?.id) await call(admin.access_token, 'DELETE', `/v1/admin/ads/campaigns/${adAudio.data.id}`);
}

console.log('\n▶ Check-in offline: paket gate, sinkron idempoten, konflik antar-gate (#26 tahap 2)');
{
  const evO = await call(P, 'POST', '/v1/ticketing/events', {
    org_id: SEED.orgs.pensiPromotor, title: `E2E Gate Offline ${Date.now()}`, city: 'Bandung', venue_name: 'Aula E2E',
    starts_at: new Date(Date.now() + 60 * 60_000).toISOString(), ends_at: new Date(Date.now() + 5 * 3600_000).toISOString(),
    ticket_types: [{ name: 'Gratis', price: 0, quota: 10, max_per_account: 4 }],
  });
  const evOId = evO.data?.id;
  await call(P, 'POST', `/v1/ticketing/events/${evOId}/publish`);
  const buyO = await call(F, 'POST', '/v1/ticketing/orders', { event_id: evOId, items: [{ ticket_type_id: evO.data?.ticket_types?.[0]?.id, quantity: 2 }] }, true);
  check('offline: fan memegang 2 tiket gratis', buyO.status === 201, [buyO.status, buyO.data?.detail]);
  const mineO = await until(() => call(F, 'GET', '/v1/ticketing/tickets/mine'), (r) => (r.data?.data ?? []).filter((t: any) => t.event.id === evOId).length === 2, 15000, 1000);
  const [t1, t2] = mineO.data.data.filter((t: any) => t.event.id === evOId);
  const fanPack = await call(F, 'GET', `/v1/ticketing/events/${evOId}/checkin-pack`);
  check('offline: fan (bukan staf) tidak bisa mengunduh paket gate → 403', fanPack.status === 403, fanPack.status);
  const pack = await call(P, 'GET', `/v1/ticketing/events/${evOId}/checkin-pack`);
  const k1 = pack.data?.tickets?.find((x: any) => x.id === t1?.id)?.k;
  check('offline: staf mengunduh paket berisi kunci gerbang (bukan secret)', pack.status === 200 && pack.data.tickets.length === 2 && /^[0-9a-f]{64}$/.test(k1 ?? '') && !('secret' in pack.data.tickets[0]), [pack.status, pack.data?.tickets?.length]);
  const qrO = await call(F, 'GET', `/v1/ticketing/tickets/${t1.id}/qr`);
  const nowQ = Date.now();
  const validQ = [nowQ - 15_000, nowQ, nowQ + 15_000].map((x) => `RAVE1.${t1.id}.${rotatingCode(k1, x)}`);
  check('offline: QR di aplikasi fan = kode dari kunci gerbang di paket', validQ.includes(qrO.data?.payload), [qrO.data?.payload, validQ]);
  const at1 = new Date(Date.now() - 90_000);
  const scan1 = { client_id: `e2e-${t1.id}-a`, payload: `RAVE1.${t1.id}.${rotatingCode(k1, at1.getTime())}`, gate: 'Gate A', scanned_at: at1.toISOString() };
  const s1 = await call(P, 'POST', `/v1/ticketing/events/${evOId}/checkin-sync`, { device_id: 'e2e-dev-A', scans: [scan1] });
  check('offline: scan 90 dtk lalu disinkronkan → masuk (kode diverifikasi pada waktu scan)', s1.status === 200 && s1.data.accepted === 1, s1.data);
  const s1b = await call(P, 'POST', `/v1/ticketing/events/${evOId}/checkin-sync`, { device_id: 'e2e-dev-A', scans: [scan1] });
  check('offline: sinkron ulang client_id sama → idempoten (tetap ok, tanpa konflik)', s1b.data?.results?.[0]?.ok === true && s1b.data?.conflicts === 0, s1b.data);
  const at2 = new Date(Date.now() - 30_000);
  const s2 = await call(P, 'POST', `/v1/ticketing/events/${evOId}/checkin-sync`, {
    device_id: 'e2e-dev-B',
    scans: [{ client_id: `e2e-${t1.id}-b`, payload: `RAVE1.${t1.id}.${rotatingCode(k1, at2.getTime())}`, gate: 'Gate B', scanned_at: at2.toISOString() }],
  });
  check('offline: tiket sama diloloskan gate lain → konflik DUPLICATE dengan gate pertama', s2.data?.conflicts === 1 && s2.data?.results?.[0]?.ticket?.gate === 'Gate A', s2.data);
  const s3 = await call(P, 'POST', `/v1/ticketing/events/${evOId}/checkin-sync`, {
    device_id: 'e2e-dev-B',
    scans: [{ client_id: `e2e-bad-time`, payload: scan1.payload, gate: 'Gate B', scanned_at: new Date(Date.now() + 3600_000).toISOString() }],
  });
  check('offline: waktu scan di masa depan → BAD_TIME', s3.data?.results?.[0]?.reason === 'BAD_TIME', s3.data);
  const qr2 = await call(F, 'GET', `/v1/ticketing/tickets/${t2.id}/qr`);
  const on2 = await call(P, 'POST', '/v1/ticketing/checkin', { event_id: evOId, payload: qr2.data?.payload, gate: 'Gate C' });
  check('offline: tiket kedua lewat scan online biasa tetap lolos', on2.data?.ok === true, on2.data);
  const st = await call(P, 'GET', `/v1/ticketing/events/${evOId}/checkin-stats`);
  check('offline: statistik menghitung scan offline + online (2 masuk)', st.data?.checked_in === 2, st.data);
}

console.log('\n▶ Tiket: jendela penjualan, presale follower, notifikasi batal (#26)');
{
  const day = 86_400_000;
  const starts = new Date(Date.now() + 20 * day);
  const base = { org_id: SEED.orgs.pensiPromotor, city: 'Bandung', venue_name: 'Aula E2E', starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + 3 * 3600_000).toISOString() };
  const bad = await call(P, 'POST', '/v1/ticketing/events', {
    ...base, title: `E2E Jendela ${Date.now()}`,
    ticket_types: [{ name: 'Salah', price: 50_000, quota: 10, sale_starts_at: new Date(Date.now() + 2 * day).toISOString(), sale_ends_at: new Date(Date.now() + day).toISOString() }],
  });
  check('tiket: sale_ends_at sebelum sale_starts_at ditolak (400)', bad.status === 400, [bad.status, bad.data?.detail]);
  const ev26 = await call(P, 'POST', '/v1/ticketing/events', {
    ...base, title: `E2E Presale ${Date.now()}`,
    ticket_types: [
      { name: 'Tutup', price: 50_000, quota: 10, sale_ends_at: new Date(Date.now() - 60_000).toISOString() },
      { name: 'Presale', price: 50_000, quota: 10, presale: true },
      { name: 'Reguler', price: 0, quota: 10 },
    ],
  });
  const ev26Id = ev26.data?.id;
  await call(P, 'POST', `/v1/ticketing/events/${ev26Id}/publish`);
  const tt = (n: string) => ev26.data?.ticket_types?.find((t: any) => t.name === n)?.id;
  check('tiket: sale_ends_at tersimpan & tampil', ev26.status === 201 && !!ev26.data?.ticket_types?.find((t: any) => t.name === 'Tutup')?.sale_ends_at, ev26.data?.ticket_types);
  const closed = await call(F, 'POST', '/v1/ticketing/orders', { event_id: ev26Id, items: [{ ticket_type_id: tt('Tutup'), quantity: 1 }] }, true);
  check('tiket: kategori lewat sale_ends_at → 422 "sudah ditutup"', closed.status === 422 && /ditutup/.test(closed.data?.detail ?? ''), [closed.status, closed.data?.detail]);
  const pre = await call(F, 'POST', '/v1/ticketing/orders', { event_id: ev26Id, items: [{ ticket_type_id: tt('Presale'), quantity: 1 }] }, true);
  check('tiket: presale tanpa follow artis line-up → 403', pre.status === 403 && /pengikut/.test(pre.data?.detail ?? ''), [pre.status, pre.data?.detail]);
  const reg = await call(F, 'POST', '/v1/ticketing/orders', { event_id: ev26Id, items: [{ ticket_type_id: tt('Reguler'), quantity: 1 }] }, true);
  check('tiket: kategori reguler (gratis) tetap bisa dibeli', reg.status === 201, [reg.status, reg.data?.detail]);
  await until(() => call(F, 'GET', `/v1/ticketing/orders/${reg.data?.order?.id}`), (r) => r.data?.status === 'PAID', 15000, 1000);
  const cancel26 = await call(P, 'POST', `/v1/ticketing/events/${ev26Id}/cancel`, { reason: 'Uji e2e notifikasi pembatalan #26' });
  check('tiket: event dibatalkan promotor', cancel26.status === 200, [cancel26.status, cancel26.data?.detail]);
  const notif26 = await until(() => call(F, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Event dibatalkan' && n.body.includes('E2E Presale')), 20000, 1000);
  check('tiket: pemegang tiket dinotifikasi saat event batal', notif26.data?.data?.some((n: any) => n.title === 'Event dibatalkan' && n.body.includes('E2E Presale')), notif26.data?.data?.slice(0, 3));
}

console.log('\n▶ Ruang tunggu penjualan tiket (#36 tahap B)');
{
  const day = 86_400_000;
  const starts = new Date(Date.now() + 30 * day);
  const evW = await call(P, 'POST', '/v1/ticketing/events', {
    org_id: SEED.orgs.pensiPromotor, title: `E2E Ruang Tunggu ${Date.now()}`, city: 'Bandung', venue_name: 'Aula E2E',
    starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + 4 * 3600_000).toISOString(),
    ticket_types: [{ name: 'Gratis', price: 0, quota: 20, max_per_account: 4 }],
  });
  const wid = evW.data?.id;
  await call(P, 'POST', `/v1/ticketing/events/${wid}/publish`);
  const wtype = evW.data?.ticket_types?.[0]?.id;
  const buyW = () => call(F, 'POST', '/v1/ticketing/orders', { event_id: wid, items: [{ ticket_type_id: wtype, quantity: 1 }] }, true);
  const setW = (changes: Record<string, unknown>, reason: string) => call(S, 'PUT', '/v1/admin/platform/settings', { changes, reason });
  const resetW = () => call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['ticketing.waiting_room_enabled'], reason: 'selesai uji e2e ruang tunggu' });
  try {
    const pubOff = await call(null, 'GET', `/v1/ticketing/events/${wid}`);
    check('default: saklar mati → event tanpa ruang tunggu, order langsung diterima', pubOff.data?.waiting_room_active === false && pubOff.data?.waiting_room === undefined, pubOff.data?.waiting_room_active);
    await setW({ 'ticketing.waiting_room_enabled': true }, 'uji e2e ruang tunggu');
    const forbid = await call(F, 'PATCH', `/v1/admin/ticketing/events/${wid}/waiting-room`, { mode: 'on' });
    check('fan tidak boleh mengubah mode ruang tunggu (403)', forbid.status === 403, forbid.status);
    const setOn = await call(S, 'PATCH', `/v1/admin/ticketing/events/${wid}/waiting-room`, { mode: 'on', note: 'uji e2e' });
    check('Super Admin memaksa mode on → aktif', setOn.status === 200 && setOn.data?.waiting_room === 'on' && setOn.data?.waiting_room_active === true, setOn.data);
    const pubOn = await until(() => call(null, 'GET', `/v1/ticketing/events/${wid}`), (r) => r.data?.waiting_room_active === true, 30000, 500);
    check('detail event publik: waiting_room_active true', pubOn.data?.waiting_room_active === true, pubOn.data?.waiting_room_active);
    const blocked = await buyW();
    check('belum diizinkan → 409 WAITING_ROOM + queue_url', blocked.status === 409 && blocked.data?.code === 'WAITING_ROOM' && blocked.data?.queue_url === `/v1/ticketing/events/${wid}/queue`, blocked);
    const st0 = await call(F, 'GET', `/v1/ticketing/events/${wid}/queue`);
    check('status sebelum gabung: not_joined', st0.data?.status === 'not_joined', st0.data);
    const j1 = await call(F, 'POST', `/v1/ticketing/events/${wid}/queue`);
    const j2 = await call(F, 'POST', `/v1/ticketing/events/${wid}/queue`);
    check('gabung antrean idempoten', j1.status === 200 && j2.status === 200 && ['waiting', 'admitted'].includes(j1.data?.status) && j1.data?.retry_after_s >= 5, [j1.data, j2.data]);
    // Job admit berjalan tiap ~5 dtk di service ticketing; di mesin berbeban (e2e paralel antar-worktree) tick bisa tertunda puluhan detik — tunggu longgar, polling hanya memakan waktu bila memang belum diizinkan.
    const adm = await until(() => call(F, 'GET', `/v1/ticketing/events/${wid}/queue`), (r) => r.data?.status === 'admitted', 120000, 3000);
    check('job admit mengizinkan masuk; admitted_until terisi', adm.data?.status === 'admitted' && !!adm.data?.admitted_until, adm.data);
    const okO = await buyW();
    check('setelah diizinkan, order sukses (gratis → PAID)', okO.status === 201 && okO.data?.order?.status === 'PAID', okO);
  } finally {
    await call(S, 'PATCH', `/v1/admin/ticketing/events/${wid}/waiting-room`, { mode: 'off' });
    await resetW();
  }
  const pubEnd = await until(() => call(null, 'GET', `/v1/ticketing/events/${wid}`), (r) => r.data?.waiting_room_active === false, 30000, 500);
  check('setting dikembalikan: ruang tunggu mati lagi', pubEnd.data?.waiting_room_active === false, pubEnd.data?.waiting_room_active);
}

console.log('\n▶ Refund tiket (permintaan pembeli, perubahan jadwal, pembatalan event, bayar terlambat)');
{
  // Endpoint /v1/ticketing/orders* dibatasi 30 permintaan/menit per akun: polling di bagian ini tiap 2,5 dtk.
  const day = 86_400_000;
  /** Panggilan endpoint order tiket fan: ulangi saat kena rate limit 30/menit (gateway kelas `tix`). */
  const callT = async (method: string, path: string, body?: unknown) => {
    for (let i = 0; ; i++) {
      const r = await call(F, method, path, body);
      if (r.status !== 429 || i >= 20) return r;
      await wait(3000);
    }
  };
  const starts = new Date(Date.now() + 30 * day);
  const evNew = await call(P, 'POST', '/v1/ticketing/events', {
    org_id: SEED.orgs.pensiPromotor, title: `E2E Refund ${Date.now()}`, city: 'Bandung', venue_name: 'Aula E2E',
    starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + 4 * 3600_000).toISOString(),
    ticket_types: [{ name: 'Reguler', price: 100_000, quota: 50, max_per_account: 4 }],
  });
  const evId = evNew.data?.id;
  await call(P, 'POST', `/v1/ticketing/events/${evId}/publish`);
  const typeId = evNew.data?.ticket_types?.[0]?.id;
  const buy = async (pay = true) => {
    const o = await call(F, 'POST', '/v1/ticketing/orders', { event_id: evId, items: [{ ticket_type_id: typeId, quantity: 1 }] }, true);
    if (pay) {
      await call(F, 'POST', `/v1/finance/invoices/${o.data?.invoice?.id}/simulate-pay`, { method: 'QRIS' }, true);
      await until(() => callT('GET', `/v1/ticketing/orders/${o.data?.order?.id}`), (r) => r.data?.status === 'PAID', 30000, 2500);
    }
    return o.data;
  };
  const setRefund = (changes: Record<string, unknown>) => call(S, 'PUT', '/v1/admin/platform/settings', { changes, reason: 'uji refund e2e' });
  const refundDone = (id: string) => until(() => callT('GET', `/v1/ticketing/orders/${id}`), (r) => r.data?.refund?.status === 'COMPLETED', 30000, 2500);

  // 1) Default kebijakan: refund atas permintaan pembeli mati.
  const o1 = await buy();
  await setRefund({ 'refund.buyer_request_enabled': false });
  const q0 = await until(() => callT('GET', `/v1/ticketing/orders/${o1.order.id}/refund`), (r) => r.data?.eligible === false, 30000, 2500);
  const r0 = await callT('POST', `/v1/ticketing/orders/${o1.order.id}/refund`);
  check('refund pembeli ditolak saat kebijakan mati (409)', q0.data?.eligible === false && r0.status === 409, [q0.data, r0.status]);

  // 2) Kebijakan dinyalakan (80%, H-7): pembeli mengajukan sendiri.
  await setRefund({ 'refund.buyer_request_enabled': true, 'refund.buyer_refund_pct': 80 });
  const q1 = await until(() => callT('GET', `/v1/ticketing/orders/${o1.order.id}/refund`), (r) => r.data?.eligible === true, 30000, 2500);
  check('pratinjau refund pembeli: 80% tanpa biaya layanan', q1.data?.reason === 'buyer_request' && q1.data?.pct === 80 && q1.data?.amount === 80_000, q1.data);
  const r1 = await callT('POST', `/v1/ticketing/orders/${o1.order.id}/refund`);
  check('pengajuan refund → order REFUNDED, tiket dibatalkan', r1.status === 200 && r1.data?.status === 'REFUNDED' && r1.data?.refund?.status === 'PENDING', r1.data);
  const d1 = await refundDone(o1.order.id);
  check('finance mengembalikan dana (ticketing → finance → ticketing)', d1.data?.refund?.status === 'COMPLETED' && d1.data?.refund?.amount === 80_000, d1.data?.refund);
  // Refund lewat adapter penyedia: REQUESTED → PENDING (sandbox) → COMPLETED oleh webhook bertanda tangan.
  const fr = await call(S, 'GET', `/v1/admin/finance/refunds?reference_id=${o1.order.id}`);
  const rf = fr.data?.data?.[0];
  check('refund melewati penyedia: PENDING → COMPLETED via webhook', rf?.status === 'COMPLETED' && rf?.provider === 'sandbox' && /^sbx_rf_/.test(rf?.provider_ref ?? '') && rf?.settled_by === 'provider', rf);
  const secret = process.env.PG_WEBHOOK_SECRET ?? 'dev-pg-webhook-secret';
  const sign = (raw: string, key = secret) => {
    const t = Math.floor(Date.now() / 1000);
    return `t=${t},v1=${createHmac('sha256', key).update(`${t}.${raw}`).digest('hex')}`;
  };
  const hook = (raw: string, sig: string) => fetch(`${BASE}/v1/webhooks/pg/sandbox`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pg-signature': sig }, body: raw });
  const lateFail = JSON.stringify({ event_id: `e2e_rf_${Date.now()}`, refund_ref: rf?.provider_ref, status: 'FAILED', failure_reason: 'uji e2e' });
  const forged = await hook(lateFail, sign(lateFail, 'kunci-palsu'));
  check('webhook refund bertanda tangan palsu ditolak (401)', forged.status === 401, forged.status);
  const genuine = await hook(lateFail, sign(lateFail));
  const rfAfter = (await call(S, 'GET', `/v1/admin/finance/refunds?reference_id=${o1.order.id}`)).data?.data?.[0];
  check('refund final tidak berubah oleh webhook susulan', genuine.status === 200 && rfAfter?.status === 'COMPLETED', [genuine.status, rfAfter?.status]);
  const recon = await call(S, 'GET', '/v1/admin/finance/reconciliation');
  const owed = recon.data?.accounts?.find((a: any) => a.account === `liability:refund:${SEED.users.fan}`)?.balance ?? 0;
  check('utang refund ke pembeli lunas & ledger seimbang', recon.data?.balanced === true && Number(owed) === 0, [recon.data?.balanced, owed]);
  const retryNone = await call(S, 'POST', `/v1/admin/finance/refunds/${o1.order.id}/retry`);
  check('refund selesai tidak bisa dikirim ulang (409)', retryNone.status === 409, retryNone.status);

  const r1b = await callT('POST', `/v1/ticketing/orders/${o1.order.id}/refund`);
  check('refund ganda ditolak (409)', r1b.status === 409, r1b.status);
  const myT = await call(F, 'GET', '/v1/ticketing/tickets/mine');
  const t1 = myT.data?.data?.find((t: any) => t.order_id === o1.order.id);
  const qrDead = t1 ? await call(F, 'GET', `/v1/ticketing/tickets/${t1.id}/qr`) : { status: 0 };
  check('tiket refund tidak bisa dipakai (QR 409)', t1?.status === 'REFUNDED' && qrDead.status === 409, [t1?.status, qrDead.status]);
  const evAfter = await call(null, 'GET', `/v1/ticketing/events/${evId}`);
  check('kuota tiket kembali ke penjualan', evAfter.data?.ticket_types?.[0]?.remaining === 50, evAfter.data?.ticket_types?.[0]);

  // 3) Jadwal berubah → refund penuh walau permintaan biasa dimatikan lagi.
  await setRefund({ 'refund.buyer_request_enabled': false });
  const o2 = await buy();
  const moved = await call(P, 'PATCH', `/v1/ticketing/events/${evId}`, { starts_at: new Date(starts.getTime() + day).toISOString(), ends_at: new Date(starts.getTime() + day + 4 * 3600_000).toISOString() });
  const q2 = await until(() => callT('GET', `/v1/ticketing/orders/${o2.order.id}/refund`), (r) => r.data?.reason === 'rescheduled', 30000, 2500);
  check('jadwal berubah → hak refund penuh termasuk biaya layanan', moved.status === 200 && q2.data?.eligible && q2.data?.pct === 100 && q2.data?.refund_fee === true, q2.data);
  const badTime = await call(P, 'PATCH', `/v1/ticketing/events/${evId}`, { ends_at: new Date(starts.getTime() - day).toISOString() });
  check('edit event: selesai sebelum mulai ditolak (400)', badTime.status === 400, badTime.status);

  // 4) Pembatalan event: order PAID direfund penuh otomatis; reservasi berjalan dihentikan.
  const o3 = await buy(false); // reservasi belum dibayar
  const fanCancel = await call(F, 'POST', `/v1/ticketing/events/${evId}/cancel`, { reason: 'Fan tidak boleh membatalkan event' });
  check('fan tidak bisa membatalkan event (403)', fanCancel.status === 403, fanCancel.status);
  const cancel = await call(P, 'POST', `/v1/ticketing/events/${evId}/cancel`, { reason: 'Venue tidak dapat digunakan (uji e2e)' });
  check('promotor membatalkan event → refund diajukan', cancel.status === 200 && cancel.data?.status === 'CANCELLED' && cancel.data?.refunds?.requested === 1, cancel.data?.refunds ?? cancel.data);
  const d2 = await refundDone(o2.order.id);
  check('pembeli event batal menerima refund penuh', d2.data?.refund?.reason === 'event_cancelled' && d2.data?.refund?.amount === 100_000, d2.data?.refund);
  const o3s = await callT('GET', `/v1/ticketing/orders/${o3.order.id}`);
  check('reservasi event batal dihentikan (CANCELLED)', o3s.data?.status === 'CANCELLED', o3s.data?.status);

  // 5) Pembayaran tetap masuk untuk reservasi event yang sudah batal → refund otomatis (tidak ditahan / dead letter).
  await call(F, 'POST', `/v1/finance/invoices/${o3.invoice.id}/simulate-pay`, { method: 'QRIS' }, true);
  const d3 = await refundDone(o3.order.id);
  check('pembayaran terlambat untuk event batal → dana dikembalikan otomatis', d3.data?.status === 'REFUNDED' && d3.data?.refund?.amount === 100_000, d3.data);

  const nRefund = await until(() => call(F, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Dana tiket dikembalikan'));
  check('pembeli menerima notifikasi refund', nRefund.data?.data?.some((n: any) => n.title === 'Dana tiket dikembalikan'));
  const nMove = (await call(F, 'GET', '/v1/notifications')).data?.data?.some((n: any) => n.title === 'Jadwal event berubah');
  check('pembeli menerima notifikasi perubahan jadwal', !!nMove);
  const queue = await call(S, 'GET', '/v1/admin/ticketing/refunds');
  check('antrean refund di back office', queue.status === 200 && queue.data?.data?.some((r: any) => r.order_id === o2.order.id), queue.status);
  await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['refund.buyer_request_enabled', 'refund.buyer_refund_pct'], reason: 'selesai uji refund e2e' });
}

console.log('\n▶ Akses per peran (fan, artis, manajer, promotor, admin, Super Admin)');
{
  const nonAdmin: [string, string][] = [['fan', F], ['artis', artistTok], ['manajer', M], ['promotor', P]];
  const probes = ['/v1/admin/platform/settings', '/v1/admin/platform/overview', '/v1/admin/qc/releases', '/v1/admin/iam/kyc', '/v1/admin/finance/reconciliation', '/v1/admin/ticketing/refunds', '/v1/admin/ads/campaigns'];
  const leaks: string[] = [];
  for (const [who, tok] of nonAdmin)
    for (const path of probes) {
      const r = await call(tok, 'GET', path);
      if (r.status !== 403) leaks.push(`${who} ${path} → ${r.status}`);
    }
  check('akun non-admin ditolak di semua endpoint back office & platform (403)', !leaks.length, leaks);

  const meOps = await call(admin.access_token, 'GET', '/v1/me');
  check('/v1/me memuat izin efektif peran (OPS tanpa refund)', meOps.data?.admin_permissions?.includes('qc.review') && !meOps.data?.admin_permissions?.includes('finance.refund'), meOps.data?.admin_permissions);
  const opsRefund = await call(admin.access_token, 'POST', `/v1/admin/ticketing/orders/${crypto.randomUUID()}/refund`, { pct: 100, refund_fee: true, note: 'uji akses peran' });
  check('OPS tidak boleh memutuskan refund (403)', opsRefund.status === 403, opsRefund.status);

  // Admin baru berperan Finance & Support (dibuat Super Admin lewat Tim Admin).
  const mk = async (role: string) => {
    const email = `e2e-${role.toLowerCase()}-${Date.now()}@rave.test`;
    const first = await login(email);
    await call(S, 'PATCH', `/v1/admin/iam/users/${first.user.id}`, { admin_role: role, reason: 'uji peran e2e' });
    return { id: first.user.id as string, tok: (await login(email)).access_token };
  };
  const fin = await mk('FINANCE');
  const sup = await mk('SUPPORT');
  const finRecon = await call(fin.tok, 'GET', '/v1/admin/finance/reconciliation');
  const finQc = await call(fin.tok, 'GET', '/v1/admin/qc/releases');
  const finPlat = await call(fin.tok, 'GET', '/v1/admin/platform/settings');
  check('Finance: buka keuangan, ditolak QC & Platform', finRecon.status === 200 && finQc.status === 403 && finPlat.status === 403, [finRecon.status, finQc.status, finPlat.status]);
  const supAudit0 = await call(sup.tok, 'GET', '/v1/admin/iam/audit-logs');
  check('Support default tidak boleh lihat audit log (403)', supAudit0.status === 403, supAudit0.status);

  // Super Admin memberi Support izin audit log → berlaku tanpa login ulang.
  const bad = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'access.role.SUPPORT': ['users.view', 'platform.everything'] }, reason: 'uji validasi izin' });
  check('izin tak dikenal ditolak (400)', bad.status === 400, bad.status);
  const grant = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'access.role.SUPPORT': ['users.view', 'finance.view', 'audit.view'] }, reason: 'Support perlu audit log (uji e2e)' });
  const supAudit1 = await until(() => call(sup.tok, 'GET', '/v1/admin/iam/audit-logs'), (r) => r.status === 200, 15000);
  check('Super Admin memberi izin → langsung berlaku tanpa login ulang', grant.status === 200 && supAudit1.status === 200, [grant.status, supAudit1.status]);
  const opsGrant = await call(admin.access_token, 'PUT', '/v1/admin/platform/settings', { changes: { 'access.role.OPS': ['finance.refund'] }, reason: 'eskalasi diri' });
  check('admin non-Super tidak bisa mengubah izin peran (403)', opsGrant.status === 403, opsGrant.status);
  await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['access.role.SUPPORT'], reason: 'selesai uji peran e2e' });
  const supAudit2 = await until(() => call(sup.tok, 'GET', '/v1/admin/iam/audit-logs'), (r) => r.status === 403, 15000);
  check('izin dicabut → akses langsung tertutup', supAudit2.status === 403, supAudit2.status);
  const supPlat = await call(sup.tok, 'GET', '/v1/admin/platform/overview');
  const supTeam = await call(sup.tok, 'GET', '/v1/admin/iam/admins');
  check('tim admin & platform tetap khusus Super Admin', supPlat.status === 403 && supTeam.status === 403, [supPlat.status, supTeam.status]);
  for (const u of [fin, sup]) await call(S, 'PATCH', `/v1/admin/iam/users/${u.id}`, { admin_role: null, reason: 'selesai uji peran e2e' });
}

// ---------------- Kontrol payout: dual control & masa tunggu rekening baru (§11.5, GO-LIVE) ----------------
{
  console.log('\n▶ Payout: dual control & masa tunggu rekening');
  const ART = (await login(SEED.emails.artist)).access_token;
  const party = SEED.artists[0].orgId;
  const wallet0 = await call(ART, 'GET', `/v1/finance/wallets/${party}`);
  const total0 = Number(wallet0.data?.balances?.total ?? 0);
  if (total0 < 400_000) {
    check('saldo wallet artis cukup untuk uji payout (≥ Rp400.000)', false, total0);
  } else {
    await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'payout.approval_threshold_idr': 100_000, 'payout.bank_change_cooldown_hours': 24 }, reason: 'uji kontrol payout e2e' });
    await until(() => call(S, 'GET', '/v1/admin/finance/payouts'), (r) => r.data?.threshold_idr === 100_000, 15000);
    const bankA = { bank: 'BCA', number: '1234567890', holder: 'Senja Kolektif' };
    // #10: rekening milik organisasi selalu ditinjau manual (belum ada KYB) → payout ditahan sampai admin finance menyetujui.
    const small = await call(ART, 'POST', '/v1/finance/payouts', { party_id: party, amount: 60_000, bank_account: bankA }, true);
    check('payout di bawah ambang → antre (REQUESTED), rekening pertama tanpa masa tunggu', small.status === 201 && small.data?.status === 'REQUESTED' && !small.data?.hold_until, [small.status, small.data]);
    const acct = await call(ART, 'GET', `/v1/finance/wallets/${party}`);
    check('#10: rekening org berstatus needs_review (alasan organization) di wallet', acct.data?.bank_account?.review_status === 'needs_review' && acct.data?.bank_account?.review_reason === 'organization', acct.data?.bank_account);
    const rq = await call(S, 'GET', '/v1/admin/finance/bank-accounts?status=needs_review');
    check('#10: antrean tinjauan rekening memuat rekening org', rq.data?.data?.some((r: any) => r.party_id === party && r.review_reason === 'organization' && r.open_payouts >= 1), rq.data);
    const heldComplete = await call(S, 'POST', `/v1/admin/finance/payouts/${small.data?.id}/complete`, { transfer_ref: 'E2E-REF-HELD' });
    check('#10: payout ke rekening needs_review ditahan (complete → 409, pesan jelas)', heldComplete.status === 409 && /menunggu tinjauan/i.test(heldComplete.data?.detail ?? ''), [heldComplete.status, heldComplete.data?.detail]);
    await new Promise((r) => setTimeout(r, 5000)); // beri kesempatan job payout (auto-complete dev) — harus melewati payout tertahan
    const stillReq = (await call(ART, 'GET', `/v1/finance/wallets/${party}`)).data?.payouts?.find((x: any) => x.id === small.data?.id);
    check('#10: job payout tidak menyelesaikan payout tertahan tinjauan rekening', stillReq?.status === 'REQUESTED', stillReq?.status);
    const ver = rq.data?.data?.find((r: any) => r.party_id === party)?.version;
    check('#10: daftar tinjauan memuat version rekening', /^[0-9a-f]{64}$/.test(ver ?? ''), ver);
    const staleApprove = await call(S, 'POST', `/v1/admin/finance/bank-accounts/${party}/decision`, { decision: 'approve', version: '0'.repeat(64) });
    check('#10: keputusan dengan version basi → 409 (TOCTOU)', staleApprove.status === 409, [staleApprove.status, staleApprove.data?.detail]);
    const noReasonReject = await call(S, 'POST', `/v1/admin/finance/bank-accounts/${party}/decision`, { decision: 'reject', version: ver });
    check('#10: menolak rekening wajib beralasan (400)', noReasonReject.status === 400, noReasonReject.status);
    const artDecide = await call(ART, 'POST', `/v1/admin/finance/bank-accounts/${party}/decision`, { decision: 'approve', version: ver });
    check('#10: non-admin tidak bisa memutus tinjauan rekening (403)', artDecide.status === 403, artDecide.status);
    const approveAcct = await call(S, 'POST', `/v1/admin/finance/bank-accounts/${party}/decision`, { decision: 'approve', version: ver, note: 'e2e: rekening org diverifikasi manual' });
    check('#10: admin menyetujui rekening → approved, payout tertahan terbuka', approveAcct.status === 200 && approveAcct.data?.review_status === 'approved' && approveAcct.data?.payouts_affected >= 1, [approveAcct.status, approveAcct.data]);
    const approveAgain = await call(S, 'POST', `/v1/admin/finance/bank-accounts/${party}/decision`, { decision: 'approve', version: ver });
    check('#10: keputusan ulang atas rekening yang sama → 409', approveAgain.status === 409, approveAgain.status);
    const selfDecide = await call(S, 'POST', `/v1/admin/finance/bank-accounts/${sa.user.id}/decision`, { decision: 'approve', version: '0'.repeat(64) });
    check('#10: admin tidak boleh memutus rekening miliknya sendiri (403)', selfDecide.status === 403, selfDecide.status);
    const auditAcct = await call(S, 'GET', '/v1/admin/iam/audit-logs/all?limit=200');
    check('#10: keputusan tinjauan rekening tercatat di audit log', JSON.stringify(auditAcct.data ?? '').includes('bank_account.review_approved') && JSON.stringify(auditAcct.data ?? '').includes('bank_account.review_list'), auditAcct.status);
    const big = await call(ART, 'POST', '/v1/finance/payouts', { party_id: party, amount: 150_000, bank_account: bankA }, true);
    check('payout di atas ambang → PENDING_APPROVAL (dual control)', big.status === 201 && big.data?.status === 'PENDING_APPROVAL' && big.data?.approval_required === true, [big.status, big.data]);
    const selfApprove = await call(ART, 'POST', `/v1/admin/finance/payouts/${big.data?.id}/approve`, {});
    check('pemohon (non-admin) tidak bisa menyetujui payout (403)', selfApprove.status === 403, selfApprove.status);
    const queue = await call(S, 'GET', '/v1/admin/finance/payouts', undefined);
    check('antrean persetujuan memuat payout PENDING_APPROVAL', queue.data?.data?.some((r: any) => r.id === big.data?.id && r.status === 'PENDING_APPROVAL'), queue.data?.counts);
    const approved = await call(S, 'POST', `/v1/admin/finance/payouts/${big.data?.id}/approve`, { note: 'cek rekening OK' });
    check('admin lain menyetujui → REQUESTED', approved.status === 200 && approved.data?.status === 'REQUESTED', [approved.status, approved.data]);
    const again = await call(S, 'POST', `/v1/admin/finance/payouts/${big.data?.id}/approve`, {});
    check('persetujuan ganda ditolak (409)', again.status === 409, again.status);
    const done = await until(
      () => call(ART, 'GET', `/v1/finance/wallets/${party}`),
      (r) => r.data?.payouts?.filter((x: any) => [small.data?.id, big.data?.id].includes(x.id)).every((x: any) => x.status === 'COMPLETED'),
      30000,
    );
    check('payout disetujui & di bawah ambang diproses job → COMPLETED', done.data?.payouts?.filter((x: any) => [small.data?.id, big.data?.id].includes(x.id)).every((x: any) => x.status === 'COMPLETED'), done.data?.payouts);

    // Tolak → dana kembali ke wallet, ledger tetap seimbang.
    const toReject = await call(ART, 'POST', '/v1/finance/payouts', { party_id: party, amount: 120_000, bank_account: bankA }, true);
    const before = Number((await call(ART, 'GET', `/v1/finance/wallets/${party}`)).data?.balances?.total ?? 0);
    const badReject = await call(S, 'POST', `/v1/admin/finance/payouts/${toReject.data?.id}/reject`, { reason: 'x' });
    check('penolakan tanpa alasan memadai ditolak (400)', badReject.status === 400, badReject.status);
    const rejected = await call(S, 'POST', `/v1/admin/finance/payouts/${toReject.data?.id}/reject`, { reason: 'Nama rekening tidak cocok dengan KYC' });
    const after = Number((await call(ART, 'GET', `/v1/finance/wallets/${party}`)).data?.balances?.total ?? 0);
    check('payout ditolak → REJECTED & dana kembali ke wallet', rejected.status === 200 && rejected.data?.status === 'REJECTED' && after === before + 120_000, [rejected.status, rejected.data?.status, before, after]);

    // Ganti rekening → penarikan berikutnya ditahan masa tunggu, tidak diproses job.
    const changed = await call(ART, 'POST', '/v1/finance/payouts', { party_id: party, amount: 60_000, bank_account: { ...bankA, number: '9988776655' } }, true);
    const holdMs = changed.data?.hold_until ? new Date(changed.data.hold_until).getTime() - Date.now() : 0;
    check('rekening baru diganti → payout tertahan ±24 jam', changed.status === 201 && changed.data?.status === 'REQUESTED' && holdMs > 23 * 3600_000, [changed.status, changed.data]);
    await new Promise((r) => setTimeout(r, 7000));
    const stillHeld = (await call(ART, 'GET', `/v1/finance/wallets/${party}`)).data?.payouts?.find((x: any) => x.id === changed.data?.id);
    check('job payout melewati payout yang masih dalam masa tunggu', stillHeld?.status === 'REQUESTED', stillHeld?.status);
    const cleanup = await call(S, 'POST', `/v1/admin/finance/payouts/${changed.data?.id}/reject`, { reason: 'Uji e2e: batalkan payout tertahan' });
    check('payout tertahan dapat ditolak sebelum dikirim', cleanup.status === 200 && cleanup.data?.status === 'REJECTED', cleanup.status);
    const reconP = await call(S, 'GET', '/v1/admin/finance/reconciliation');
    check('ledger tetap seimbang setelah payout & penolakan', reconP.data?.balanced === true, reconP.data && { d: reconP.data.total_debit, c: reconP.data.total_credit });
    const notifs = await until(() => call(ART, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Penarikan dana ditolak'), 15000);
    check('pemilik wallet menerima notifikasi penolakan', notifs.data?.data?.some((n: any) => n.title === 'Penarikan dana ditolak'));
    await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['payout.approval_threshold_idr', 'payout.bank_change_cooldown_hours'], reason: 'selesai uji payout e2e' });
  }
}

// ---------------- Integrasi Super Admin: email & payment gateway (Midtrans) ----------------
{
  console.log('\n▶ Integrasi: email & payment gateway');
  const { createServer } = await import('node:http');
  const { createHash, createHmac } = await import('node:crypto');
  const SECRET = 'e2e-relay-secret-' + Date.now();
  const got: { to: string; tag: string; sigOk: boolean }[] = [];
  const relay = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      const ts = String(req.headers['x-rave-timestamp'] ?? '');
      const sigOk = req.headers['x-rave-signature'] === createHmac('sha256', SECRET).update(`${ts}.${body}`).digest('hex');
      try {
        const m = JSON.parse(body);
        got.push({ to: m.to, tag: m.tag, sigOk });
      } catch {}
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"relay-ok"}');
    });
  });
  await new Promise<void>((r) => relay.listen(0, '127.0.0.1', () => r()));
  const relayUrl = `http://127.0.0.1:${(relay.address() as any).port}/send`;

  const opsInt = await call(admin.access_token, 'GET', '/v1/admin/platform/integrations');
  check('integrasi khusus Super Admin (admin OPS 403)', opsInt.status === 403, opsInt.status);
  const int0 = await call(S, 'GET', '/v1/admin/platform/integrations');
  check('integrasi: awalnya memakai env', int0.status === 200 && int0.data?.data?.every((x: any) => x.source === 'env'), int0.data?.data?.map((x: any) => x.source));

  const badEmail = await call(S, 'PUT', '/v1/admin/platform/integrations/email', { provider: 'webhook', config: { EMAIL_FROM: 'RAVE <no-reply@rave.test>' }, secrets: {}, reason: 'uji validasi e2e' });
  check('integrasi email: field wajib kosong ditolak (400)', badEmail.status === 400 && badEmail.data?.errors?.some((e: any) => e.path === 'EMAIL_WEBHOOK_URL'), badEmail.data?.errors);
  const putEmail = await call(S, 'PUT', '/v1/admin/platform/integrations/email', {
    provider: 'webhook',
    config: { EMAIL_FROM: 'RAVE <no-reply@rave.test>', EMAIL_WEBHOOK_URL: relayUrl },
    secrets: { MESSAGING_WEBHOOK_SECRET: SECRET },
    reason: 'uji relay email e2e',
  });
  check('integrasi email disimpan; rahasia hanya tampil termasking', putEmail.status === 200 && putEmail.data?.source === 'dashboard' && putEmail.data?.secrets?.MESSAGING_WEBHOOK_SECRET === `••••${SECRET.slice(-4)}` && !JSON.stringify(putEmail.data).includes(SECRET), putEmail.data);
  // OTP login baru dikirim lewat konfigurasi dasbor (cache service ±15 dtk).
  const otpTo = `e2e-otp-${Date.now()}@rave.test`;
  const delivered = await until(
    async () => {
      await callOtpClass('POST', '/v1/auth/otp', { channel: 'email', destination: otpTo });
      return got.find((g) => g.to === otpTo && g.tag === 'otp');
    },
    (g) => !!g,
    40000,
    8000,
  );
  check('OTP login terkirim lewat relay dari dasbor (HMAC valid)', !!delivered && delivered.sigOk, got.slice(-3));
  const testMail = await call(S, 'POST', '/v1/admin/platform/integrations/email/test', { to: 'qa@rave.test' });
  check('email uji dari dasbor terkirim', testMail.data?.ok === true && got.some((g) => g.to === 'qa@rave.test' && g.tag === 'test'), testMail.data);
  const keep = await call(S, 'PUT', '/v1/admin/platform/integrations/email', { provider: 'webhook', config: { EMAIL_FROM: 'RAVE <halo@rave.test>', EMAIL_WEBHOOK_URL: relayUrl }, secrets: {}, reason: 'ganti pengirim e2e' });
  check('menyimpan tanpa mengisi ulang rahasia → rahasia lama dipertahankan', keep.data?.secrets?.MESSAGING_WEBHOOK_SECRET === `••••${SECRET.slice(-4)}`, keep.data?.secrets);
  const resetEmail = await call(S, 'DELETE', '/v1/admin/platform/integrations/email', { reason: 'selesai uji e2e' });
  check('integrasi email dikembalikan ke env', resetEmail.data?.source === 'env', resetEmail.data?.source);

  // WhatsApp: provider webhook (BSP) untuk OTP + pesan uji; lalu Meta untuk webhook status masuk (tanpa memanggil Graph asli).
  {
    const WA_SECRET = 'e2e-wa-relay-' + Date.now();
    const waGot: { to: string; type: string; otp?: string; sigOk: boolean }[] = [];
    const waRelay = createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        const ts = String(req.headers['x-rave-timestamp'] ?? '');
        const sigOk = req.headers['x-rave-signature'] === createHmac('sha256', WA_SECRET).update(`${ts}.${body}`).digest('hex');
        try {
          const m = JSON.parse(body);
          waGot.push({ to: m.to, type: m.type, otp: m.otpCode, sigOk });
        } catch {}
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"id":"wa-relay-ok"}');
      });
    });
    await new Promise<void>((r) => waRelay.listen(0, '127.0.0.1', () => r()));
    const waUrl = `http://127.0.0.1:${(waRelay.address() as any).port}/wa`;

    const opsWa = await call(admin.access_token, 'PUT', '/v1/admin/platform/integrations/whatsapp', { provider: 'webhook', config: { WHATSAPP_WEBHOOK_URL: waUrl }, secrets: {}, reason: 'uji akses e2e' });
    check('integrasi WhatsApp khusus Super Admin (admin OPS 403)', opsWa.status === 403, opsWa.status);
    const badWa = await call(S, 'PUT', '/v1/admin/platform/integrations/whatsapp', { provider: 'meta', config: { WA_PHONE_NUMBER_ID: '12345678' }, secrets: {}, reason: 'uji validasi e2e' });
    check('WhatsApp meta tanpa access token ditolak (400)', badWa.status === 400 && badWa.data?.errors?.some((e: any) => e.path === 'WA_ACCESS_TOKEN'), badWa.data?.errors);
    const badId = await call(S, 'PUT', '/v1/admin/platform/integrations/whatsapp', { provider: 'meta', config: { WA_PHONE_NUMBER_ID: 'abc' }, secrets: { WA_ACCESS_TOKEN: 'EAAGe2e0000' }, reason: 'uji validasi e2e' });
    check('WhatsApp meta: Phone Number ID non-numerik ditolak (400)', badId.status === 400 && badId.data?.errors?.some((e: any) => e.path === 'WA_PHONE_NUMBER_ID'), badId.data?.errors);

    const putWa = await call(S, 'PUT', '/v1/admin/platform/integrations/whatsapp', { provider: 'webhook', config: { WHATSAPP_WEBHOOK_URL: waUrl }, secrets: { WHATSAPP_WEBHOOK_SECRET: WA_SECRET }, reason: 'uji relay WhatsApp e2e' });
    check('WhatsApp (webhook BSP) disimpan; rahasia termasking', putWa.status === 200 && putWa.data?.source === 'dashboard' && putWa.data?.secrets?.WHATSAPP_WEBHOOK_SECRET === `••••${WA_SECRET.slice(-4)}` && !JSON.stringify(putWa.data).includes(WA_SECRET), putWa.data);
    const waPhone = `0812${String(Date.now()).slice(-8)}`;
    const waDelivered = await until(
      async () => {
        await callOtpClass('POST', '/v1/auth/otp', { channel: 'whatsapp', destination: waPhone });
        return waGot.find((g) => g.to === `62${waPhone.slice(1)}` && g.type === 'whatsapp' && !!g.otp);
      },
      (g) => !!g,
      40000,
      8000,
    );
    check('OTP WhatsApp terkirim lewat relay dari dasbor (nomor E.164, HMAC valid, kode tidak kosong)', !!waDelivered && waDelivered.sigOk && /^\d{6}$/.test(waDelivered.otp ?? ''), waGot.slice(-3));
    const badTo = await call(S, 'POST', '/v1/admin/platform/integrations/whatsapp/test', { to: '12' });
    check('pesan uji WhatsApp: nomor tidak valid → 400', badTo.status === 400, badTo.status);
    const noTo = await call(S, 'POST', '/v1/admin/platform/integrations/whatsapp/test', {});
    check('provider webhook tanpa nomor tujuan → 400 (tidak ada uji koneksi)', noTo.status === 400, noTo.status);
    const waTest = await call(S, 'POST', '/v1/admin/platform/integrations/whatsapp/test', { to: '081200000001' });
    check('pesan uji WhatsApp dari dasbor terkirim (nomor termasking di respons)', waTest.data?.ok === true && waGot.some((g) => g.to === '6281200000001' && g.sigOk) && !JSON.stringify(waTest.data).includes('81200000001'), waTest.data);
    const opsTest = await call(admin.access_token, 'POST', '/v1/admin/platform/integrations/whatsapp/test', { to: '081200000001' });
    check('pesan uji WhatsApp: admin OPS 403', opsTest.status === 403, opsTest.status);

    // Webhook status masuk dari Meta (tanda tangan app secret).
    const APP_SECRET = 'e2e-app-secret-' + Date.now();
    const VERIFY = 'e2e-verify-' + Date.now();
    const putMeta = await call(S, 'PUT', '/v1/admin/platform/integrations/whatsapp', {
      provider: 'meta',
      config: { WA_PHONE_NUMBER_ID: '106540352242922', WA_OTP_TEMPLATE: 'rave_otp', WA_TEMPLATE_LANG: 'id' },
      secrets: { WA_ACCESS_TOKEN: 'EAAGe2e' + Date.now(), WA_APP_SECRET: APP_SECRET, WA_VERIFY_TOKEN: VERIFY },
      reason: 'uji webhook Meta e2e',
    });
    const metaJson = JSON.stringify(putMeta.data);
    check('WhatsApp meta disimpan; token/app secret/verify token tidak ada di respons', putMeta.status === 200 && putMeta.data?.provider === 'meta' && !metaJson.includes(APP_SECRET) && !metaJson.includes(VERIFY) && !metaJson.includes('EAAGe2e'), putMeta.data?.secrets);
    const listWa = await call(S, 'GET', '/v1/admin/platform/integrations');
    const listJson = JSON.stringify(listWa.data);
    check('daftar integrasi memuat URL webhook WhatsApp & tidak membocorkan rahasia', listWa.data?.whatsapp_webhook_url?.endsWith('/v1/webhooks/whatsapp') && !listJson.includes(APP_SECRET) && !listJson.includes(VERIFY) && !listJson.includes('EAAGe2e'));
    const hub = (t: string) => fetch(`${BASE}/v1/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${encodeURIComponent(t)}&hub.challenge=987654`);
    // Cache konfigurasi service notification ±15 dtk.
    let hv = await hub(VERIFY);
    for (let i = 0; i < 12 && hv.status !== 200; i++) {
      await wait(3000);
      hv = await hub(VERIFY);
    }
    check('webhook Meta GET: verify token benar → 200 + challenge', hv.status === 200 && (await hv.text()) === '987654', hv.status);
    check('webhook Meta GET: verify token salah → 403', (await hub('salah')).status === 403);
    check('webhook Meta GET: parameter ganda → 403 (bukan 500)', (await fetch(`${BASE}/v1/webhooks/whatsapp?hub.mode=subscribe&hub.mode=subscribe&hub.verify_token=${VERIFY}&hub.challenge=1`)).status === 403);
    const wamid = `wamid.E2E${Date.now()}`;
    const waBody = JSON.stringify({ object: 'whatsapp_business_account', entry: [{ id: 'W', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', statuses: [{ id: wamid, status: 'delivered', timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: '6281200000002' }] } }] }] });
    const postWa = (body: string, sig?: string) => fetch(`${BASE}/v1/webhooks/whatsapp`, { method: 'POST', headers: { 'content-type': 'application/json', ...(sig ? { 'x-hub-signature-256': sig } : {}) }, body });
    const goodSig = 'sha256=' + createHmac('sha256', APP_SECRET).update(waBody).digest('hex');
    check('webhook Meta POST tanpa tanda tangan → 401', (await postWa(waBody)).status === 401);
    check('webhook Meta POST tanda tangan salah → 401', (await postWa(waBody, 'sha256=' + createHmac('sha256', 'lain').update(waBody).digest('hex'))).status === 401);
    const ok1 = await postWa(waBody, goodSig);
    check('webhook Meta POST bertanda tangan sah → 200 diproses', ok1.status === 200 && (await ok1.json()).processed === 1, ok1.status);
    const ok2 = await postWa(waBody, goodSig);
    check('webhook Meta POST diulang (replay) → 200 idempoten', ok2.status === 200);
    const stats = await until(() => call(S, 'GET', '/v1/admin/platform/integrations/whatsapp/delivery'), (r) => (r.data?.last_24h?.delivered ?? 0) >= 1, 10000, 1000);
    check('ringkasan status pengiriman 24 jam di dasbor (delivered = 1, bukan 2)', stats.data?.last_24h?.delivered === 1, stats.data);

    const resetWa = await call(S, 'DELETE', '/v1/admin/platform/integrations/whatsapp', { reason: 'selesai uji WhatsApp e2e' });
    check('integrasi WhatsApp dikembalikan ke env', resetWa.data?.source === 'env', resetWa.data?.source);
    waRelay.close();
  }

  // Payment gateway: Midtrans (sandbox) dengan server key uji — pembayaran dikonfirmasi lewat notifikasi bertanda tangan.
  const SK = 'SB-Mid-server-e2e' + Date.now();
  const badPg = await call(S, 'PUT', '/v1/admin/platform/integrations/payment', { provider: 'midtrans', config: { MIDTRANS_MODE: 'sandbox' }, secrets: {}, reason: 'uji validasi e2e' });
  check('Midtrans tanpa server key ditolak (400)', badPg.status === 400, badPg.status);
  const putPg = await call(S, 'PUT', '/v1/admin/platform/integrations/payment', { provider: 'midtrans', config: { MIDTRANS_MODE: 'sandbox', MIDTRANS_CLIENT_KEY: 'SB-Mid-client-e2e' }, secrets: { MIDTRANS_SERVER_KEY: SK }, reason: 'uji Midtrans e2e' });
  check('Midtrans disimpan, server key termasking', putPg.status === 200 && putPg.data?.provider === 'midtrans' && !JSON.stringify(putPg.data).includes(SK), putPg.data?.secrets);
  const pgTest = await call(S, 'POST', '/v1/admin/platform/integrations/payment/test', {});
  check('uji koneksi Midtrans memberi hasil terstruktur (kunci uji → tidak valid / tak terjangkau)', pgTest.status === 200 && pgTest.data?.ok === false && typeof pgTest.data?.message === 'string', pgTest.data);

  const starts = new Date(Date.now() + 40 * 86_400_000);
  const ev = await call(P, 'POST', '/v1/ticketing/events', {
    org_id: SEED.orgs.pensiPromotor, title: `E2E Midtrans ${Date.now()}`, city: 'Jakarta', venue_name: 'Aula PG',
    starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + 3 * 3600_000).toISOString(),
    ticket_types: [{ name: 'Reguler', price: 75_000, quota: 10, max_per_account: 2 }],
  });
  await call(P, 'POST', `/v1/ticketing/events/${ev.data?.id}/publish`);
  const ord = await call(F, 'POST', '/v1/ticketing/orders', { event_id: ev.data?.id, items: [{ ticket_type_id: ev.data?.ticket_types?.[0]?.id, quantity: 1 }] }, true);
  const inv = ord.data?.invoice;
  // Tunggu cache konfigurasi finance (±15 dtk) memakai Midtrans: checkout tidak lagi "sandbox".
  const co = await until(() => call(F, 'POST', `/v1/finance/invoices/${inv?.id}/checkout`, { finish_url: 'https://evil.example/steal' }), (r) => r.status !== 200 || r.data?.provider !== 'sandbox', 30000, 3000);
  check('checkout Midtrans dengan kunci uji ditolak penyedia → 502/503 (bukan 500)', co.status === 502 || co.status === 503, [co.status, co.data?.detail]);
  const sim = await call(F, 'POST', `/v1/finance/invoices/${inv?.id}/simulate-pay`, { method: 'QRIS' }, true);
  check('simulasi bayar sandbox masih bisa untuk invoice yang belum ke Midtrans', sim.status === 200 || sim.status === 409, sim.status);
  // Invoice kedua: dibayar lewat notifikasi Midtrans bertanda tangan.
  const ord2 = await call(F, 'POST', '/v1/ticketing/orders', { event_id: ev.data?.id, items: [{ ticket_type_id: ev.data?.ticket_types?.[0]?.id, quantity: 1 }] }, true);
  const inv2 = ord2.data?.invoice;
  const gross = `${inv2?.amount}.00`;
  const note = (status: string, sig?: string) => ({
    order_id: inv2?.id, status_code: '200', gross_amount: gross, transaction_status: status, fraud_status: 'accept', payment_type: 'qris',
    transaction_id: `e2e-${inv2?.id}`, settlement_time: new Date().toISOString().slice(0, 19).replace('T', ' '),
    signature_key: sig ?? createHash('sha512').update(`${inv2?.id}200${gross}${SK}`).digest('hex'),
  });
  const forged = await fetch(BASE + '/v1/webhooks/pg/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(note('settlement', 'f'.repeat(128))) });
  check('notifikasi Midtrans dengan signature palsu ditolak (401)', forged.status === 401, forged.status);
  const pending = await fetch(BASE + '/v1/webhooks/pg/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(note('pending')) });
  check('notifikasi pending diterima tanpa mengubah status', pending.status === 200, pending.status);
  const settle = await fetch(BASE + '/v1/webhooks/pg/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(note('settlement')) });
  const settleAgain = await fetch(BASE + '/v1/webhooks/pg/midtrans', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(note('settlement')) });
  const paidOrder = await until(() => call(F, 'GET', `/v1/ticketing/orders/${ord2.data?.order?.id}`), (r) => r.data?.status === 'PAID', 30000, 2500);
  check('settlement Midtrans bertanda tangan → invoice & order PAID, notifikasi ulang idempoten', settle.status === 200 && settleAgain.status === 200 && paidOrder.data?.status === 'PAID', [settle.status, settleAgain.status, paidOrder.data?.status]);
  const invAfter = await call(F, 'GET', `/v1/finance/invoices/${inv2?.id}`);
  check('invoice mencatat penyedia midtrans', invAfter.data?.provider === 'midtrans' && invAfter.data?.status === 'PAID', invAfter.data && { p: invAfter.data.provider, s: invAfter.data.status });
  const reconPg = await call(S, 'GET', '/v1/admin/finance/reconciliation');
  check('ledger seimbang setelah pembayaran Midtrans', reconPg.data?.balanced === true, reconPg.data && { d: reconPg.data.total_debit, c: reconPg.data.total_credit });
  await call(S, 'DELETE', '/v1/admin/platform/integrations/payment', { reason: 'selesai uji Midtrans e2e' });
  await call(P, 'POST', `/v1/ticketing/events/${ev.data?.id}/cancel`, { reason: 'selesai uji e2e' }).catch(() => null);
  relay.close();
}

// ---------------- Batch 1 go-live: hak admin, KYC, force majeure, refund booking, kode rilis ----------------
{
  console.log('\n▶ Batch 1 go-live (audit 2026-11-12)');
  // Suite panjang: token akses (15 mnt) dari awal sudah kedaluwarsa → perbarui lewat refresh token (rotasi), tanpa OTP baru.
  const renew = async (sess: { refresh_token: string }) => {
    const r = await callOtpClass('POST', '/v1/auth/token', { grant_type: 'refresh_token', refresh_token: sess.refresh_token });
    if (r.status !== 200) throw new Error(`refresh gagal: ${JSON.stringify(r.data)}`);
    return r.data.access_token as string;
  };
  const P = await renew(promotor);
  const M = await renew(manager);
  const S = await renew(sa);
  const OPS = await renew(admin);
  const artistOrg = SEED.artists[0].orgId;
  // A1 — admin back office bukan OWNER semua org/wallet
  const opsPayout = await call(OPS, 'POST', '/v1/finance/payouts', { party_id: artistOrg, amount: 100_000, bank_account: { bank: 'BCA', number: '5555666677', holder: 'Penyusup' } }, true);
  check('A1: admin OPS tidak bisa menarik dana wallet org lain (403)', opsPayout.status === 403, opsPayout.status);
  const opsMember = await call(OPS, 'POST', `/v1/orgs/${SEED.orgs.pensiPromotor}/members`, { email: `e2e-sneak-${Date.now()}@rave.test`, role: 'FINANCE' });
  check('A1: admin OPS tidak bisa menambah anggota ke org promotor (403)', opsMember.status === 403, opsMember.status);
  const opsWallet = await call(OPS, 'GET', `/v1/finance/wallets/${artistOrg}`);
  check('A1: admin dengan izin finance.view tetap bisa MEMBACA wallet', opsWallet.status === 200, opsWallet.status);
  const opsReveal = await call(OPS, 'POST', `/v1/admin/finance/payouts/${crypto.randomUUID()}/reveal`, {});
  check('A1/B2: membuka nomor rekening butuh izin finance.payout (OPS 403)', opsReveal.status === 403, opsReveal.status);

  // B3 — KYC wajib untuk menarik dana & membuat event; KYC tidak bisa disetujui sendiri
  const nk = await login(`e2e-nokyc-${Date.now()}@rave.test`);
  const nkPayout = await call(nk.access_token, 'POST', '/v1/finance/payouts', { party_id: nk.user.id, amount: 60_000, bank_account: { bank: 'BCA', number: '1112223334', holder: 'Tanpa KYC' } }, true);
  check('B3: penarikan tanpa verifikasi akun ditolak (403)', nkPayout.status === 403 && /Verifikasi akun/.test(nkPayout.data?.detail ?? ''), [nkPayout.status, nkPayout.data?.detail]);
  const nkOrg = await call(nk.access_token, 'POST', '/v1/orgs', { type: 'PROMOTOR', name: `E2E Promotor Tanpa KYC ${Date.now()}`, city: 'Jakarta' });
  const nk2 = await login(nk.user.email);
  const st0 = new Date(Date.now() + 50 * 86_400_000);
  const nkEvent = await call(nk2.access_token, 'POST', '/v1/ticketing/events', {
    org_id: nkOrg.data?.id, title: 'Event Tanpa KYC', city: 'Jakarta', venue_name: 'Aula Tanpa KYC',
    starts_at: st0.toISOString(), ends_at: new Date(st0.getTime() + 3 * 3600_000).toISOString(), ticket_types: [{ name: 'Reguler', price: 50_000, quota: 10, max_per_account: 2 }],
  });
  check('B3: membuat event bertiket tanpa KYC ditolak (403)', nkOrg.status === 201 && nkEvent.status === 403, [nkOrg.status, nkEvent.status, nkEvent.data?.detail ?? nkEvent.data?.errors]);
  // KYC individu digabung ke verifikasi akun: endpoint lama menolak level INDIVIDUAL; KYB butuh akun terverifikasi.
  const ownKyc = await call(OPS, 'POST', '/v1/me/kyc', { level: 'INDIVIDUAL', full_name: 'Admin RAVE', id_number: '3174000011112222' });
  check('satu verifikasi: KYC individu lama ditolak → arahkan ke Verifikasi akun (400)', ownKyc.status === 400 && /Verifikasi akun/.test(ownKyc.data?.detail ?? ''), [ownKyc.status, ownKyc.data?.detail]);
  const kybUnverified = await call(nk2.access_token, 'POST', '/v1/me/kyc', { level: 'BUSINESS', org_id: nkOrg.data?.id, business_name: 'PT Uji Tanpa Verifikasi', nib: '1234567890123' });
  check('satu verifikasi: KYB memerlukan akun terverifikasi dulu (409)', kybUnverified.status === 409, [kybUnverified.status, kybUnverified.data?.detail]);
  const noReason = await call(S, 'POST', `/v1/admin/iam/kyc/${crypto.randomUUID()}/decision`, { approve: false });
  check('B3: penolakan KYC wajib beralasan / pengajuan harus ada', noReason.status === 400 || noReason.status === 404, noReason.status);

  // Verifikasi akun (badge Verified) — data lengkap + kontak OTP → ajukan → review admin users.verify → cabut
  const vu = await login(`e2e-verify-${Date.now()}@rave.test`);
  const V = vu.access_token;
  const vEarly = await call(V, 'POST', '/v1/me/verification', {});
  check('verifikasi: pengajuan dengan data belum lengkap ditolak (400)', vEarly.status === 400, vEarly.status);
  const vYoung = await call(V, 'PATCH', '/v1/me', { birth_date: '2020-01-01' });
  check('verifikasi: usia < 13 tahun ditolak (400)', vYoung.status === 400, vYoung.status);
  const vPatch = await call(V, 'PATCH', '/v1/me', {
    full_name: 'Uji Verifikasi E2E', birth_date: '1998-07-20', gender: 'undisclosed', bio: 'Pendengar setia skena indie lokal sejak SMA.',
    socials: ['https://instagram.com/e2e.rave'], avatar_url: '/v1/catalog/media/e2e-avatar.jpg', city: 'Bandung', id_number: '3273 0120 0798 0001',
  });
  check('verifikasi: profil lengkap tersimpan (tanggal lahir tidak bergeser zona waktu)', vPatch.status === 200 && vPatch.data?.birth_date === '1998-07-20' && vPatch.data?.gender === 'undisclosed', [vPatch.status, vPatch.data?.birth_date]);
  check('verifikasi: NIK disimpan terenkripsi — klien hanya menerima versi tersamar', vPatch.data?.id_number_masked === '************0001' && !JSON.stringify(vPatch.data).includes('3273012007980001'), vPatch.data?.id_number_masked);
  const wa = `0812${String(Date.now()).slice(-8)}`;
  const waOtp = await call(V, 'POST', '/v1/me/contact/otp', { channel: 'whatsapp', destination: wa });
  const waBad = await call(V, 'POST', '/v1/me/contact/verify', { channel: 'whatsapp', destination: wa, code: waOtp.data?.dev_code === '000000' ? '111111' : '000000' });
  check('verifikasi: kode OTP kontak salah ditolak (401)', waBad.status === 401, waBad.status);
  const waOk = await call(V, 'POST', '/v1/me/contact/verify', { channel: 'whatsapp', destination: wa, code: waOtp.data?.dev_code });
  check('verifikasi: WhatsApp tertaut lewat OTP', waOk.status === 200 && waOk.data?.phone === `+62${wa.slice(1)}`, [waOtp.status, waOk.status, waOk.data?.phone]);
  const other = await login(`e2e-verify-other-${Date.now()}@rave.test`);
  const waSteal = await call(other.access_token, 'POST', '/v1/me/contact/otp', { channel: 'whatsapp', destination: wa });
  check('verifikasi: nomor milik akun lain tidak bisa ditautkan (409)', waSteal.status === 409, waSteal.status);
  const vState = await call(V, 'GET', '/v1/me/verification');
  check('verifikasi: daftar periksa lengkap', vState.data?.complete === true && vState.data?.status === 'NONE', vState.data);
  const vReq = await call(V, 'POST', '/v1/me/verification', {});
  check('verifikasi: pengajuan PENDING', vReq.status === 200 && vReq.data?.status === 'PENDING', [vReq.status, vReq.data]);
  const vLocked = await call(V, 'PATCH', '/v1/me', { full_name: 'Nama Lain' });
  check('verifikasi: nama lengkap terkunci selama review (409)', vLocked.status === 409, vLocked.status);
  const vFan = await call(V, 'GET', '/v1/admin/iam/verifications');
  check('verifikasi: antrean admin tertutup untuk fan (403)', vFan.status === 403, vFan.status);
  const vNoReason = await call(OPS, 'POST', `/v1/admin/iam/verifications/${vReq.data?.id}/decision`, { approve: false });
  check('verifikasi: penolakan wajib beralasan (400)', vNoReason.status === 400, vNoReason.status);
  const vApprove = await call(OPS, 'POST', `/v1/admin/iam/verifications/${vReq.data?.id}/decision`, { approve: true });
  const vMe = await call(V, 'GET', '/v1/me');
  check('verifikasi: OPS menyetujui → badge aktif, tier tidak berubah', vApprove.status === 200 && vMe.data?.verified === true && vMe.data?.verification_status === 'VERIFIED' && vMe.data?.premium === false, [vApprove.status, vMe.data?.verified, vMe.data?.premium]);
  check('satu verifikasi: persetujuan sekaligus KYC identitas (syarat tarik dana & event)', vMe.data?.kyc_status === 'VERIFIED', vMe.data?.kyc_status);
  const vList = await call(S, 'GET', `/v1/admin/iam/users?verification=VERIFIED&q=${encodeURIComponent(vu.user.email)}`);
  check('verifikasi: filter pengguna terverifikasi di dasbor admin', vList.data?.data?.length === 1 && vList.data.data[0].verified === true, vList.data?.data?.length);
  const vNotif = await until(() => call(V, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => /terverifikasi/i.test(n.title)), 15000, 1000);
  check('verifikasi: pengguna menerima notifikasi persetujuan', vNotif.data?.data?.some((n: any) => /terverifikasi/i.test(n.title)));
  const vRevoke = await call(S, 'POST', `/v1/admin/iam/users/${vu.user.id}/verification/revoke`, { reason: 'Uji e2e pencabutan' });
  check('verifikasi: admin mencabut verifikasi → badge & KYC identitas ikut dicabut', vRevoke.status === 200 && vRevoke.data?.verified === false && vRevoke.data?.kyc_status !== 'VERIFIED' && vRevoke.data?.verification_status !== 'VERIFIED', [vRevoke.status, vRevoke.data?.verified, vRevoke.data?.kyc_status]);

  // KYC: WhatsApp opsional (`kyc.require_phone` bawaan mati) — tanpa nomor tetap bisa diajukan & disetujui; dinyalakan → wajib lagi
  const np = await login(`e2e-nophone-${Date.now()}@rave.test`);
  await call(np.access_token, 'PATCH', '/v1/me', {
    full_name: 'Uji Tanpa WhatsApp', birth_date: '1997-03-02', gender: 'undisclosed', bio: 'Pendengar setia skena indie lokal sejak SMA.',
    socials: ['https://instagram.com/e2e.nophone'], avatar_url: '/v1/catalog/media/e2e-avatar.jpg', city: 'Bandung', id_number: '3273 0120 0797 0002',
  });
  const npState = await call(np.access_token, 'GET', '/v1/me/verification');
  check('KYC opsional: tanpa WhatsApp daftar periksa lengkap & required tanpa phone', npState.data?.complete === true && npState.data?.checklist?.phone === false && Array.isArray(npState.data?.required) && !npState.data.required.includes('phone') && npState.data.required.includes('email'), npState.data);
  const npReq = await call(np.access_token, 'POST', '/v1/me/verification', {});
  check('KYC opsional: pengajuan tanpa WhatsApp diterima (PENDING)', npReq.status === 200 && npReq.data?.status === 'PENDING', [npReq.status, npReq.data?.status]);
  const npOk = await call(OPS, 'POST', `/v1/admin/iam/verifications/${npReq.data?.id}/decision`, { approve: true });
  const npMe = await call(np.access_token, 'GET', '/v1/me');
  check('KYC opsional: admin menyetujui tanpa WhatsApp → VERIFIED', npOk.status === 200 && npMe.data?.verification_status === 'VERIFIED', [npOk.status, npMe.data?.verification_status]);
  // Hilir: penarikan dana & event bertiket membaca flag KYC dari IAM → pengguna tanpa WhatsApp yang disetujui dianggap terverifikasi
  const npTok = await login(np.user.email);
  const npPayout = await call(npTok.access_token, 'POST', '/v1/finance/payouts', { party_id: npTok.user.id, amount: 60_000, bank_account: { bank: 'BCA', number: '1112223334', holder: 'Tanpa WA' } }, true);
  check('KYC opsional: penarikan tidak ditolak karena KYC (bukan "Verifikasi akun wajib")', !/Verifikasi akun wajib/.test(npPayout.data?.detail ?? '') && npMe.data?.kyc_status === 'VERIFIED', [npPayout.status, npPayout.data?.detail, npMe.data?.kyc_status]);
  const npOrg = await call(npTok.access_token, 'POST', '/v1/orgs', { type: 'PROMOTOR', name: `E2E Promotor Tanpa WA ${Date.now()}`, city: 'Jakarta' });
  const npTok2 = await login(np.user.email);
  const npSt = new Date(Date.now() + 50 * 86_400_000);
  const npEvent = await call(npTok2.access_token, 'POST', '/v1/ticketing/events', {
    org_id: npOrg.data?.id, title: 'Event Tanpa WA', city: 'Jakarta', venue_name: 'Aula Tanpa WA',
    starts_at: npSt.toISOString(), ends_at: new Date(npSt.getTime() + 3 * 3600_000).toISOString(), ticket_types: [{ name: 'Reguler', price: 50_000, quota: 10, max_per_account: 2 }],
  });
  check('KYC opsional: pembuatan event bertiket oleh pengguna tanpa WhatsApp diterima (201)', npOrg.status === 201 && npEvent.status === 201, [npOrg.status, npEvent.status, npEvent.data?.detail]);
  const npAudit = await call(S, 'GET', '/v1/admin/iam/audit-logs/all?limit=200');
  const npApproved = (npAudit.data?.data ?? []).find((l: any) => l.action === 'verification.approved' && l.data?.userId === np.user.id);
  check('KYC opsional: audit verification.approved memuat phone_verified=false & phone_required=false', npApproved?.data?.phone_verified === false && npApproved?.data?.phone_required === false, npApproved?.data);
  const pubCfgNp = await call(null, 'GET', '/v1/platform/config');
  check('kyc.require_phone tidak tampil di konfigurasi publik', pubCfgNp.status === 200 && !('kyc.require_phone' in (pubCfgNp.data?.settings ?? {})), Object.keys(pubCfgNp.data?.settings ?? {}).filter((k) => k.startsWith('kyc')));
  const reqPhoneOn = await call(S, 'PUT', '/v1/admin/platform/settings', { changes: { 'kyc.require_phone': true }, reason: 'uji e2e WhatsApp wajib' });
  await new Promise((r) => setTimeout(r, 2000));
  const np2 = await login(`e2e-nophone2-${Date.now()}@rave.test`);
  await call(np2.access_token, 'PATCH', '/v1/me', {
    full_name: 'Uji Wajib WhatsApp', birth_date: '1997-03-02', gender: 'undisclosed', bio: 'Pendengar setia skena indie lokal sejak SMA.',
    socials: ['https://instagram.com/e2e.nophone2'], avatar_url: '/v1/catalog/media/e2e-avatar.jpg', city: 'Bandung', id_number: '3273 0120 0797 0003',
  });
  const np2Req = await call(np2.access_token, 'POST', '/v1/me/verification', {});
  const np2State = await call(np2.access_token, 'GET', '/v1/me/verification');
  await call(S, 'POST', '/v1/admin/platform/settings/reset', { keys: ['kyc.require_phone'], reason: 'selesai uji e2e WhatsApp wajib' });
  check('KYC: require_phone=true → tanpa WhatsApp ditolak (400) & phone ada di required', reqPhoneOn.status === 200 && np2Req.status === 400 && np2State.data?.required?.includes('phone') && np2State.data?.complete === false, [reqPhoneOn.status, np2Req.status, np2State.data?.required]);

  // Detail & hapus pengguna dari back office
  const ud = await call(OPS, 'GET', `/v1/admin/iam/users/${vu.user.id}`);
  check('detail pengguna: OPS (users.view) melihat profil, metode masuk & aktivitas', ud.status === 200 && ud.data?.user?.full_name === 'Uji Verifikasi E2E' && ud.data?.identities?.length === 2 && ud.data?.activity?.some((a: any) => a.action === 'verification.approved' && a.actor_name), [ud.status, ud.data?.identities?.length]);
  const udOps = await call(OPS, 'DELETE', `/v1/admin/iam/users/${vu.user.id}`, { reason: 'uji hapus oleh OPS' });
  check('hapus pengguna khusus Super Admin (OPS 403)', udOps.status === 403, udOps.status);
  const udNoReason = await call(S, 'DELETE', `/v1/admin/iam/users/${vu.user.id}`, {});
  check('hapus pengguna wajib beralasan (400)', udNoReason.status === 400, udNoReason.status);
  const udOwner = await call(S, 'DELETE', `/v1/admin/iam/users/${promotor.user.id}`, { reason: 'uji hapus owner' });
  check('OWNER organisasi tidak bisa dihapus (409)', udOwner.status === 409, [udOwner.status, udOwner.data?.detail]);
  const udAdmin = await call(S, 'DELETE', `/v1/admin/iam/users/${admin.user.id}`, { reason: 'uji hapus admin' });
  check('akun admin aktif tidak bisa dihapus (409)', udAdmin.status === 409, udAdmin.status);
  const udDel = await call(S, 'DELETE', `/v1/admin/iam/users/${vu.user.id}`, { reason: 'Akun uji e2e, dibersihkan' });
  const udMe = await call(V, 'GET', '/v1/me');
  const udGone = await call(S, 'GET', `/v1/admin/iam/users/${vu.user.id}`);
  check('Super Admin menghapus akun → data dianonimkan, tidak tampil lagi', udDel.status === 200 && udMe.status === 404 && udGone.status === 404, [udDel.status, udMe.status, udGone.status]);
  const relog = await login(vu.user.email);
  check('email akun terhapus bisa mendaftar ulang sebagai akun baru', !!relog.user?.id && relog.user.id !== vu.user.id && relog.user.verified === false, relog.user?.id);

  // Kurasi artwork — khusus Super Admin
  const artOps = await call(OPS, 'GET', '/v1/admin/artwork');
  const artS = await call(S, 'GET', '/v1/admin/artwork?filter=all');
  check('kurasi artwork khusus Super Admin (OPS 403, Super Admin 200)', artOps.status === 403 && artS.status === 200 && artS.data?.data?.length > 0, [artOps.status, artS.status]);
  const curRel = (globalThis as any).__e2eCoverRelease ?? artS.data?.data?.[0]?.id;
  const reqChange = await call(S, 'POST', `/v1/admin/artwork/${curRel}/request-change`, { reason: 'Logo pihak ketiga terlihat di artwork' });
  check('Super Admin meminta artis mengganti artwork', reqChange.status === 200, reqChange.status);
  const badReplace = await call(S, 'POST', `/v1/admin/artwork/${curRel}/replace`, { cover_url: 'https://example.com/a.jpg', reason: 'uji URL eksternal' });
  check('penggantian artwork dengan URL eksternal ditolak (400)', badReplace.status === 400, badReplace.status);

  // B7 — rilis tidak boleh memakai URL audio eksternal
  const ART = (await login(SEED.emails.artist)).access_token;
  const ext = await call(ART, 'POST', '/v1/studio/releases', { artist_id: SEED.artists[0].id, title: 'E2E Eksternal', type: 'SINGLE', genre: 'indie-pop', release_date: '2027-01-01', tracks: [{ title: 'x', audio_url: 'https://example.com/a.mp3', duration_ms: 1000 }] });
  check('B7: audio eksternal ditolak (422/400)', ext.status === 422 || ext.status === 400, [ext.status, ext.data?.detail]);
  const badUpc = await call(ART, 'POST', '/v1/studio/releases', { artist_id: SEED.artists[0].id, title: 'E2E UPC', type: 'SINGLE', genre: 'indie-pop', release_date: '2027-01-01', upc: '899000000001', tracks: [] });
  check('B7: UPC dengan check digit salah ditolak', badUpc.status === 422 || badUpc.status === 400, badUpc.status);

  // Booking sampai BOOKED (DP dibayar) untuk menguji force majeure (B6) & refund booking (B1).
  const bookToBooked = async (name: string, days: number) => {
    const d = new Date(Date.now() + days * 86_400_000).toISOString().slice(0, 10);
    const iq = await call(P, 'POST', '/v1/booking/inquiries', { ...inqBody, event_name: name, event_date: d, hold: true }, true);
    const id = iq.data?.id;
    await call(M, 'POST', `/v1/booking/bookings/${id}/offers`, { fee: 20_000_000, dp_pct: 50, settlement_days_before: 7, message: 'offer e2e' }, true);
    const ac = await call(P, 'POST', `/v1/booking/bookings/${id}/accept`);
    const kid = ac.data?.contract?.id;
    await until(() => call(P, 'GET', `/v1/booking/contracts/${kid}/preview-url`), (r) => r.status === 200, 60000, 1000);
    for (const tok of [P, M]) {
      const o = await call(tok, 'POST', `/v1/booking/contracts/${kid}/sign/request-otp`, {});
      await call(tok, 'POST', `/v1/booking/contracts/${kid}/sign/verify-otp`, { code: o.data?.dev_code });
    }
    const dpInv = await until(() => call(P, 'GET', `/v1/finance/invoices?reference_id=${id}`), (r) => r.data?.data?.some((i: any) => i.purpose === 'BOOKING_DP'), 30000, 1000);
    const dpI = dpInv.data?.data?.find((i: any) => i.purpose === 'BOOKING_DP');
    await call(P, 'POST', `/v1/finance/invoices/${dpI?.id}/simulate-pay`, { method: 'VA' }, true);
    const bk = await until(() => call(P, 'GET', `/v1/booking/bookings/${id}`), (r) => r.data?.status === 'BOOKED', 30000, 1000);
    // Bagian escrow DP (tanpa biaya layanan platform, yang tidak ikut dikembalikan saat batal).
    return { id, status: bk.data?.status as string, dp: Number(dpI?.escrow_amount ?? dpI?.amount ?? 0) };
  };

  const fm = await bookToBooked('E2E Force Majeure', 45 + Math.floor(Math.random() * 300));
  check('booking uji B6 mencapai BOOKED (DP dibayar)', fm.status === 'BOOKED', fm.status);
  const fmNoEvidence = await call(P, 'POST', `/v1/booking/bookings/${fm.id}/cancel`, { reason: 'Banjir besar', force_majeure: true });
  check('B6: klaim force majeure tanpa bukti ditolak (422)', fmNoEvidence.status === 422, fmNoEvidence.status);
  const fmClaim = await call(P, 'POST', `/v1/booking/bookings/${fm.id}/cancel`, { reason: 'Banjir besar', force_majeure: true, evidence: 'Surat BPBD nomor 123/2026 tentang status darurat banjir kota', incurred_costs: 2_000_000 });
  check('B6: klaim force majeure → DISPUTED (bukan batal sepihak)', fmClaim.status === 200 && fmClaim.data?.status === 'DISPUTED' && !!fmClaim.data?.force_majeure_claim, [fmClaim.status, fmClaim.data?.status]);
  const disputes = await call(S, 'GET', '/v1/admin/disputes');
  const dsp = disputes.data?.data?.find((x: any) => x.booking_id === fm.id && x.status === 'OPEN');
  check('B6: sengketa berjenis FORCE_MAJEURE dengan bukti tampil di mediasi', dsp?.kind === 'FORCE_MAJEURE' && !!dsp?.evidence && dsp?.claimed_costs === 2_000_000, dsp);
  // #11: sengketa tanpa putusan > 14 hari → dieskalasi job dispute-escalation; booking tetap DISPUTED & dana tetap ditahan.
  if (process.env.DATABASE_URL) {
    const { default: pg } = await import('pg');
    const edb = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await edb.connect();
    try {
      await edb.query(`UPDATE booking.disputes SET created_at = now() - interval '15 days' WHERE id=$1 AND status='OPEN'`, [dsp?.id]);
      const esc = await until(() => call(S, 'GET', '/v1/admin/disputes'), (r) => !!r.data?.data?.find((x: any) => x.id === dsp?.id)?.escalated_at, 60_000, 1500);
      const ed = esc.data?.data?.find((x: any) => x.id === dsp?.id);
      check('#11: sengketa lewat 14 hari dieskalasi (escalated_at, age_days ≥ 15), masih OPEN', !!ed?.escalated_at && ed.age_days >= 15 && ed.status === 'OPEN', ed);
      const escBk = await call(P, 'GET', `/v1/booking/bookings/${fm.id}`);
      check('#11: eskalasi tidak mengubah status booking (tetap DISPUTED, tanpa refund/pencairan otomatis)', escBk.data?.status === 'DISPUTED', escBk.data?.status);
    } finally {
      await edb.end();
    }
  }
  const wal0 = Number((await call(ART, 'GET', `/v1/finance/wallets/${artistOrg}`)).data?.balances?.offair ?? 0);
  const resolved = await call(S, 'POST', `/v1/admin/disputes/${dsp?.id}/resolve`, { outcome: 'FORCE_MAJEURE', note: 'Bukti valid, biaya riil disetujui sebagian', awarded_costs: 1_000_000 });
  check('B6: mediator memutus force majeure dengan biaya riil', resolved.status === 200 && resolved.data?.awarded_costs === 1_000_000, [resolved.status, resolved.data]);
  const fmBk = await until(() => call(P, 'GET', `/v1/booking/bookings/${fm.id}`), (r) => r.data?.status === 'FORCE_MAJEURE', 15000, 1000);
  check('B6: booking berstatus FORCE_MAJEURE setelah putusan', fmBk.data?.status === 'FORCE_MAJEURE', fmBk.data?.status);
  // B1 — sisa DP direfund lewat mesin refund (baris refunds → dispatch → selesai di sandbox)
  const rf = await until(
    () => call(S, 'GET', `/v1/admin/finance/refunds?kind=booking&reference_id=${fm.id}`),
    (r) => r.data?.data?.length > 0 && r.data.data.every((x: any) => x.status === 'COMPLETED'),
    40000,
    1500,
  );
  const rfTotal = (rf.data?.data ?? []).reduce((a: number, x: any) => a + Number(x.amount), 0);
  check('B1: refund booking tercatat & terkirim ke promotor (escrow DP − biaya riil; biaya layanan tidak dikembalikan)', rf.data?.data?.length > 0 && rfTotal === fm.dp - 1_000_000 && rf.data.data.every((x: any) => x.status === 'COMPLETED'), [rfTotal, fm.dp, rf.data?.data?.map((x: any) => x.status)]);
  const wal1 = Number((await until(() => call(ART, 'GET', `/v1/finance/wallets/${artistOrg}`), (r) => Number(r.data?.balances?.offair ?? 0) !== wal0, 15000, 1000)).data?.balances?.offair ?? 0);
  check('B4/B6: biaya riil ke artis dipotong komisi & PPh (net < 1.000.000)', wal1 > wal0 && wal1 - wal0 < 1_000_000, [wal0, wal1]);
  const pNotif = await until(() => call(P, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Dana booking dikembalikan'), 15000, 1000);
  check('B1: promotor menerima notifikasi refund booking', pNotif.data?.data?.some((n: any) => n.title === 'Dana booking dikembalikan'));
  const reconB1 = await call(S, 'GET', '/v1/admin/finance/reconciliation');
  check('ledger seimbang setelah force majeure & refund booking', reconB1.data?.balanced === true, reconB1.data && { d: reconB1.data.total_debit, c: reconB1.data.total_credit });

  // ---- RAVE Pro: langganan B2B organisasi (BRD §4.1, REQ-PAY-03) ----
  console.log('\n▶ RAVE Pro (langganan B2B)');
  {
    const promOrg = SEED.orgs.pensiPromotor;
    const mgmtOrg = ((await call(M, 'GET', '/v1/me')).data?.orgs ?? []).find((o: any) => o.type === 'MANAGEMENT')?.id as string;
    // Bersihkan sisa run sebelumnya (dev DB non-isolasi).
    for (const o of [promOrg, mgmtOrg]) {
      const st0 = await call(S, 'GET', `/v1/admin/pro/orgs/${o}`);
      if (st0.data?.subscription?.entitled) await call(S, 'POST', `/v1/admin/pro/orgs/${o}/revoke`, { reason: 'reset e2e RAVE Pro' });
    }
    const plans = await call(null, 'GET', '/v1/pro/plans?org_type=PROMOTOR');
    const proPlan = plans.data?.plans?.find((p: any) => p.plan === 'PRO');
    check('katalog paket publik: Starter & Pro untuk promotor, take rate Pro 3% + 5%', plans.status === 200 && plans.data?.enabled === true && plans.data.plans.length === 2 && proPlan?.monthly > 0 && plans.data.take_rate.pro.promotor_service_fee_pct === 3 && plans.data.take_rate.pro.artist_commission_pct === 5, plans.data);
    const mgmtPlans = await call(null, 'GET', '/v1/pro/plans?org_type=MANAGEMENT');
    check('paket Label (multi-roster) ditawarkan ke manajemen', mgmtPlans.data?.plans?.some((p: any) => p.plan === 'LABEL'), mgmtPlans.data?.plans?.map((p: any) => p.plan));
    const outsider = await call(ART, 'GET', `/v1/pro/orgs/${promOrg}`);
    check('status RAVE Pro org tertutup untuk non-anggota (403)', outsider.status === 403, outsider.status);
    const insNo = await call(P, 'GET', `/v1/booking/pro/insights?org_id=${promOrg}`);
    check('Insight Pro tanpa langganan → 402 PRO_REQUIRED', insNo.status === 402 && insNo.data?.code === 'PRO_REQUIRED', [insNo.status, insNo.data]);
    const q1 = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/quote`, { plan: 'PRO', cycle: 'MONTHLY' });
    const ppn = Math.round((proPlan.monthly * Math.round(plans.data.ppn_pct * 100)) / 10000);
    check('quote: harga dasar + PPN', q1.data?.subtotal === proPlan.monthly && q1.data?.ppn === ppn && q1.data?.total === proPlan.monthly + ppn && q1.data?.mode === 'NEW', q1.data);
    const co = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/checkout`, { plan: 'PRO', cycle: 'MONTHLY' });
    const co2 = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/checkout`, { plan: 'PRO', cycle: 'MONTHLY' });
    check('checkout → invoice SUBSCRIPTION (idempoten untuk klik ganda)', co.status === 201 && co.data?.invoice?.purpose === 'SUBSCRIPTION' && co.data.invoice.amount == q1.data?.total && co2.status === 200 && co2.data?.invoice?.id === co.data.invoice.id, [co.status, co2.status, co.data?.invoice]);
    const badPlan = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/checkout`, { plan: 'LABEL', cycle: 'MONTHLY' });
    check('paket Label ditolak untuk promotor (422)', badPlan.status === 422, badPlan.status);
    const coAgain = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/checkout`, { plan: 'PRO', cycle: 'MONTHLY' });
    await call(P, 'POST', `/v1/finance/invoices/${coAgain.data?.invoice?.id}/simulate-pay`, { method: 'VA' }, true);
    const act = await until(() => call(P, 'GET', `/v1/pro/orgs/${promOrg}`), (r) => r.data?.subscription?.entitled === true, 20000, 1000);
    check('pembayaran → RAVE Pro aktif (paket Pro, bulanan, perpanjangan otomatis)', act.data?.subscription?.status === 'ACTIVE' && act.data.subscription.plan === 'PRO' && act.data.subscription.auto_renew === true && act.data?.orders?.[0]?.status === 'PAID', act.data?.subscription);
    {
      const oid = act.data?.orders?.[0]?.id;
      const own = await pdfGet(P, `/v1/pro/orgs/${promOrg}/orders/${oid}/invoice.pdf`);
      check('invoice PDF RAVE Pro: OWNER org → 200 application/pdf', own.status === 200 && own.type.startsWith('application/pdf') && own.isPdf && /^attachment; filename="INV-PRO-\d{6}-[0-9A-F]{8}\.pdf"$/.test(own.disp), own);
      const other = await pdfGet(M, `/v1/pro/orgs/${promOrg}/orders/${oid}/invoice.pdf`);
      const viaOwnOrg = await pdfGet(M, `/v1/pro/orgs/${mgmtOrg}/orders/${oid}/invoice.pdf`);
      check('invoice PDF RAVE Pro: org lain (langsung / lewat org sendiri) → 404', other.status === 404 && viaOwnOrg.status === 404, [other.status, viaOwnOrg.status]);
    }
    const meP = await until(() => call(P, 'GET', '/v1/me'), (r) => r.data?.orgs?.find((o: any) => o.id === promOrg)?.pro?.plan === 'PRO', 20000, 1000);
    check('profil /v1/me: org promotor membawa status Pro', meP.data?.orgs?.find((o: any) => o.id === promOrg)?.pro?.plan === 'PRO', meP.data?.orgs);
    const reconPro = await call(S, 'GET', '/v1/admin/finance/reconciliation');
    check('ledger seimbang setelah pembayaran langganan (pendapatan + PPN keluaran)', reconPro.data?.balanced === true, reconPro.data && { d: reconPro.data.total_debit, c: reconPro.data.total_credit });

    // Take rate Pro pada booking baru: service fee promotor 3% (manajemen tidak Pro → komisi artis tetap standar).
    // Tanggal unik per run (DB dev dipakai ulang; slot kalender run sebelumnya tidak bentrok).
    const dPro = new Date(Date.now() + (200 + (Math.floor(Date.now() / 60_000) % 150)) * 86_400_000).toISOString().slice(0, 10);
    const iqPro = await call(P, 'POST', '/v1/booking/inquiries', { ...inqBody, event_name: 'E2E Pro Take Rate', event_date: dPro, hold: true }, true);
    await call(M, 'POST', `/v1/booking/bookings/${iqPro.data?.id}/offers`, { fee: 10_000_000, dp_pct: 50, settlement_days_before: 7, message: 'offer Pro' }, true);
    const bPro = await until(() => call(P, 'GET', `/v1/booking/bookings/${iqPro.data?.id}`), (r) => r.data?.take_rate?.promotor_pro === true, 20000, 1000);
    check('booking promotor Pro: service fee 3% (Rp300.000 dari Rp10 jt)', bPro.data?.take_rate?.promotor_service_fee_pct === 3 && bPro.data?.invoice?.service_fee === 300_000 && bPro.data?.take_rate?.locked === false, [bPro.data?.take_rate, bPro.data?.invoice]);
    const bProM = await call(M, 'GET', `/v1/booking/bookings/${iqPro.data?.id}`);
    check('sisi manajemen: komisi artis standar 7%, status Pro promotor tidak terlihat', bProM.data?.take_rate?.artist_commission_pct === 7 && bProM.data?.take_rate?.promotor_pro === undefined, bProM.data?.take_rate);
    const accPro = await call(P, 'POST', `/v1/booking/bookings/${iqPro.data?.id}/accept`);
    const bLock = await call(P, 'GET', `/v1/booking/bookings/${iqPro.data?.id}`);
    check('kontrak terbit → take rate Pro dikunci di booking', accPro.data?.status === 'CONTRACT_SENT' && bLock.data?.take_rate?.locked === true && bLock.data?.take_rate?.promotor_service_fee_pct === 3, [accPro.data?.status, bLock.data?.take_rate]);

    const ins = await call(P, 'GET', `/v1/booking/pro/insights?org_id=${promOrg}&days=90`);
    check('Insight Pro: KPI booking, tren bulanan, kota & roster', ins.status === 200 && ins.data?.kpis?.inquiries >= 1 && Array.isArray(ins.data?.monthly) && Array.isArray(ins.data?.by_city) && ins.data?.features?.csv_export === true, [ins.status, ins.data?.kpis]);
    const csv = await fetch(`${BASE}/v1/booking/pro/insights.csv?org_id=${promOrg}`, { headers: { authorization: `Bearer ${P}` } });
    const csvText = await csv.text();
    check('Insight Pro: ekspor CSV (paket Pro)', csv.status === 200 && csvText.startsWith('id,created,status') && csvText.includes('E2E Pro Take Rate'), [csv.status, csvText.slice(0, 80)]);

    const qUp = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/quote`, { plan: 'PRO', cycle: 'YEARLY' });
    check('upgrade ke tahunan: kredit prorata sisa periode', qUp.data?.mode === 'UPGRADE' && qUp.data?.credit > 0 && qUp.data?.credit <= proPlan.monthly, qUp.data);
    const down = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/checkout`, { plan: 'STARTER', cycle: 'MONTHLY' });
    check('downgrade dijadwalkan ke perpanjangan berikutnya (tanpa tagihan)', down.status === 200 && down.data?.scheduled === true && down.data?.subscription?.next_plan === 'STARTER' && down.data?.subscription?.plan === 'PRO', down.data?.subscription);
    const undo = await call(P, 'DELETE', `/v1/pro/orgs/${promOrg}/scheduled-change`);
    check('jadwal downgrade dibatalkan', undo.data?.subscription?.next_plan === null, undo.data?.subscription);
    const cancel = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/cancel`, { reason: 'uji e2e' });
    check('berhenti berlangganan: tetap aktif sampai akhir periode', cancel.data?.subscription?.cancel_at_period_end === true && cancel.data?.subscription?.entitled === true, cancel.data?.subscription);
    const resume = await call(P, 'POST', `/v1/pro/orgs/${promOrg}/resume`);
    check('lanjutkan langganan: perpanjangan otomatis aktif kembali', resume.data?.subscription?.auto_renew === true, resume.data?.subscription);
    const nPro = await until(() => call(P, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'RAVE Pro paket Pro aktif'), 15000, 1000);
    check('pemilik org menerima notifikasi RAVE Pro aktif', nPro.data?.data?.some((n: any) => n.title === 'RAVE Pro paket Pro aktif'));

    // A1 — tagihan lama yang sudah diganti tetap dilunasi (halaman bayar masih terbuka): langganan tidak berubah, dana dikembalikan.
    {
      const pgSecret = process.env.PG_WEBHOOK_SECRET ?? 'dev-pg-webhook-secret';
      const pgSign = (raw: string) => {
        const t = Math.floor(Date.now() / 1000);
        return `t=${t},v1=${createHmac('sha256', pgSecret).update(`${t}.${raw}`).digest('hex')}`;
      };
      const payLate = (inv: any) => {
        const raw = JSON.stringify({ event_id: `e2e_pro_${Date.now()}_${Math.random()}`, intent_id: inv.id, status: 'PAID', amount: inv.amount, paid_at: new Date().toISOString(), method: 'VA' });
        return fetch(`${BASE}/v1/webhooks/pg/sandbox`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-pg-signature': pgSign(raw) }, body: raw });
      };
      const cA = await call(M, 'POST', `/v1/pro/orgs/${mgmtOrg}/checkout`, { plan: 'PRO', cycle: 'MONTHLY' });
      const cB = await call(M, 'POST', `/v1/pro/orgs/${mgmtOrg}/checkout`, { plan: 'LABEL', cycle: 'MONTHLY' });
      check('checkout baru membatalkan tagihan lama', cA.status === 201 && cB.status === 201 && cA.data?.invoice?.id !== cB.data?.invoice?.id, [cA.status, cB.status]);
      const late = await payLate(cA.data?.invoice);
      const stLate = await call(M, 'GET', `/v1/pro/orgs/${mgmtOrg}`);
      const rfLate = await until(() => call(S, 'GET', `/v1/admin/finance/refunds?reference_id=${encodeURIComponent(cA.data?.invoice?.reference_id)}`), (r) => r.data?.data?.length > 0, 15000, 1000);
      check('A1: tagihan yang sudah diganti lalu dibayar → langganan tidak berubah, dana dikembalikan penuh', late.status === 200 && !stLate.data?.subscription?.entitled && stLate.data?.pending_order?.id === cB.data?.order?.id && Number(rfLate.data?.data?.[0]?.amount) === Number(cA.data?.invoice?.amount), [late.status, stLate.data?.subscription, rfLate.data?.data?.[0]]);
      await call(M, 'POST', `/v1/finance/invoices/${cB.data?.invoice?.id}/simulate-pay`, { method: 'VA' }, true);
      const actB = await until(() => call(M, 'GET', `/v1/pro/orgs/${mgmtOrg}`), (r) => r.data?.subscription?.entitled === true, 15000, 1000);
      const dbl = await payLate(cB.data?.invoice);
      const rfDbl = await until(() => call(S, 'GET', `/v1/admin/finance/refunds?reference_id=${encodeURIComponent(cB.data?.invoice?.reference_id)}`), (r) => r.status === 200, 3000, 500);
      check('A1: webhook ganda untuk tagihan yang sudah lunas diabaikan (tanpa refund, langganan tetap)', actB.data?.subscription?.plan === 'LABEL' && dbl.status === 200 && !(rfDbl.data?.data?.length > 0), [actB.data?.subscription?.plan, dbl.status, rfDbl.data?.data?.length]);
      const reconA1 = await call(S, 'GET', '/v1/admin/finance/reconciliation');
      check('ledger seimbang setelah pembayaran terlambat & refund langganan', reconA1.data?.balanced === true, reconA1.data && { d: reconA1.data.total_debit, c: reconA1.data.total_credit });
      await call(S, 'POST', `/v1/admin/pro/orgs/${mgmtOrg}/revoke`, { reason: 'reset sebelum uji komplimen' });
    }

    // Back Office
    const adm = await call(OPS, 'GET', '/v1/admin/pro/subscriptions');
    check('Back Office: daftar langganan & MRR (finance.view)', adm.status === 200 && adm.data?.summary?.active >= 1 && adm.data?.summary?.mrr >= proPlan.monthly, [adm.status, adm.data?.summary]);
    const grantOps = await call(OPS, 'POST', `/v1/admin/pro/orgs/${mgmtOrg}/grant`, { plan: 'LABEL', months: 3, reason: 'mitra label e2e' });
    check('beri paket komplimen butuh izin billing.manage (OPS 403)', grantOps.status === 403, grantOps.status);
    const grant = await call(S, 'POST', `/v1/admin/pro/orgs/${mgmtOrg}/grant`, { plan: 'LABEL', months: 3, reason: 'mitra label e2e' });
    check('Super Admin memberi paket Label komplimen 3 bulan', grant.status === 200 && grant.data?.subscription?.source === 'COMPLIMENTARY' && grant.data?.subscription?.plan === 'LABEL', [grant.status, grant.data?.subscription]);
    const grantPaid = await call(S, 'POST', `/v1/admin/pro/orgs/${promOrg}/grant`, { plan: 'PRO', months: 1, reason: 'tidak boleh menimpa' });
    check('paket komplimen tidak menimpa langganan berbayar (409)', grantPaid.status === 409, grantPaid.status);
    const bArt = await until(() => call(M, 'GET', `/v1/booking/bookings/${iqPro.data?.id}`), (r) => r.status === 200, 3000, 500);
    check('booking berkontrak tetap memakai tarif terkunci walau manajemen kini Pro', bArt.data?.take_rate?.artist_commission_pct === 7 && bArt.data?.take_rate?.locked === true, bArt.data?.take_rate);
    const rep = await call(S, 'GET', '/v1/admin/reports/pro');
    check('laporan layanan RAVE Pro (MRR, aktif, tabel langganan)', rep.status === 200 && rep.data?.kpis?.[0]?.value >= proPlan.monthly && rep.data?.table?.rows?.length >= 2, [rep.status, rep.data?.kpis]);
    for (const o of [promOrg, mgmtOrg]) await call(S, 'POST', `/v1/admin/pro/orgs/${o}/revoke`, { reason: 'bersihkan data uji e2e' });
    const after = await call(P, 'GET', `/v1/pro/orgs/${promOrg}`);
    check('pencabutan admin → hak Pro berakhir', after.data?.subscription?.entitled === false && after.data?.subscription?.status === 'CANCELLED', after.data?.subscription);
    await call(P, 'POST', `/v1/booking/bookings/${iqPro.data?.id}/cancel`, { reason: 'bersihkan data uji e2e' }).catch(() => null);
  }

  // ---- Royalti streaming bulanan (BRD §4.3, §7.5, REQ-ROY-02..04) ----
  console.log('\n▶ Royalti streaming');
  {
    // Stream qualified dari pendengar Premium → pendapatan langganan teratribusi ke lagu yang ia dengar (UCPS).
    const PREM = (await login(SEED.emails.premium)).access_token;
    const ps = await call(PREM, 'POST', '/v1/playback/sessions', { track_id: track.id, quality: 'normal' });
    const pq = await call(PREM, 'POST', '/v1/events/play', {
      events: [
        { session_id: ps.data?.session_id, track_id: track.id, type: 'start', position_ms: 0, played_ms: 0, at: new Date().toISOString() },
        { session_id: ps.data?.session_id, track_id: track.id, type: 'progress', position_ms: 60000, played_ms: 60000, at: new Date().toISOString() },
      ],
    });
    check('pendengar Premium menghasilkan stream qualified', pq.data?.qualified === 1, pq.data);
    const rl = await call(S, 'GET', '/v1/admin/royalty/periods');
    const per = rl.data?.allow_open_period as string;
    check('daftar periode royalti (mode dev boleh menghitung bulan berjalan)', rl.status === 200 && /^\d{4}-\d{2}$/.test(per ?? ''), rl.data);
    const opsCompute = await call(OPS, 'POST', `/v1/admin/royalty/periods/${per}/compute`, { ad_revenue_idr: 0 });
    check('menghitung royalti butuh izin royalty.manage (OPS 403)', opsCompute.status === 403, opsCompute.status);
    const closed = await call(S, 'POST', '/v1/admin/royalty/periods/2999-01/compute', { ad_revenue_idr: 0 });
    check('periode yang belum berakhir ditolak (409)', closed.status === 409, closed.status);
    // Bersihkan run sebelumnya di DB dev (periode berjalan bisa sudah terbit) — e2e terisolasi selalu mulai kosong.
    const prevRun = await call(S, 'GET', `/v1/admin/royalty/periods/${per}`);
    if (prevRun.data?.status === 'PUBLISHED') console.log('  … periode sudah terbit di DB ini — uji hitung dilewati');
    else {
      const c1 = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/compute`, { ad_revenue_idr: 1_000_000, note: 'e2e' });
      const sumGross = (c1.data?.statements ?? []).reduce((a: number, s: any) => a + s.gross, 0);
      check('draf UCPS: porsi pemegang hak = dibagikan + ditahan + tak bertuan; Σ statement = dibagikan', c1.status === 200 && c1.data?.status === 'DRAFT' && c1.data.rightsholder_pool === c1.data.distributed + c1.data.held + c1.data.unclaimed - c1.data.released_held && sumGross === c1.data.distributed && c1.data.revenue.premium > 0, c1.data && { pool: c1.data.rightsholder_pool, dist: c1.data.distributed, held: c1.data.held, un: c1.data.unclaimed, sumGross, prem: c1.data.revenue?.premium });
      check('statement: bruto = cadangan + PPh + dibayar + dibawa (− bawaan)', (c1.data?.statements ?? []).every((s: any) => s.gross + s.carry_in === s.reserve + s.withholding + s.payable + s.carry_out), c1.data?.statements?.slice(0, 3));
      const c2 = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/compute`, { ad_revenue_idr: 1_000_000, premium_revenue_idr: 500_000 });
      check('hitung ulang dengan angka Premium final Finance', c2.data?.revenue?.premium === 500_000 && c2.data?.revenue?.premium_override === true, c2.data?.revenue);
      const ap = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/approve`, {});
      const locked = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/compute`, { ad_revenue_idr: 0 });
      check('disetujui → angka terkunci (hitung ulang 409)', ap.data?.status === 'APPROVED' && locked.status === 409, [ap.data?.status, locked.status]);
      const ro = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/reopen`, {});
      await call(S, 'POST', `/v1/admin/royalty/periods/${per}/approve`, {});
      const top = [...(c2.data?.statements ?? [])].sort((a: any, b: any) => b.payable - a.payable)[0];
      const wBefore = top ? Number((await call(S, 'GET', `/v1/finance/wallets/${top.party_id}`)).data?.balances?.royalty ?? 0) : 0;
      const pb = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/publish`, {});
      check('dibuka kembali lalu disetujui & diterbitkan', ro.data?.status === 'DRAFT' && pb.data?.status === 'PUBLISHED', [ro.data?.status, pb.data?.status, pb.data?.detail]);
      const recon = await call(S, 'GET', '/v1/admin/finance/reconciliation');
      check('ledger seimbang setelah statement royalti', recon.data?.balanced === true, recon.data && { d: recon.data.total_debit, c: recon.data.total_credit });
      if (top) {
        const wAfter = Number((await call(S, 'GET', `/v1/finance/wallets/${top.party_id}`)).data?.balances?.royalty ?? 0);
        check('saldo wallet sumber royalti bertambah sebesar yang dibayarkan', wAfter - wBefore === top.payable, [wBefore, wAfter, top.payable]);
        const ov = await call(S, 'GET', `/v1/royalty/statements?party_id=${top.party_id}`);
        const det = await call(S, 'GET', `/v1/royalty/statements/${per}?party_id=${top.party_id}`);
        const lineSum = (det.data?.lines ?? []).reduce((a: number, l: any) => a + l.total, 0);
        check('statement pihak: per lagu, per sumber, per kota; Σ baris = bruto', ov.data?.data?.some((r: any) => r.period === per) && lineSum === det.data?.totals?.gross && Array.isArray(det.data?.by_city) && det.data?.by_source?.premium >= 0, [lineSum, det.data?.totals]);
        const other = await call(P, 'GET', `/v1/royalty/statements?party_id=${top.party_id}`);
        check('statement pihak lain tertutup (403)', other.status === 403 || top.party_id === SEED.orgs.pensiPromotor, other.status);
        const csvRes = await fetch(`${BASE}/v1/royalty/statements/${per}/export.csv?party_id=${top.party_id}`, { headers: { authorization: `Bearer ${S}` } });
        check('statement CSV', csvRes.status === 200 && (await csvRes.text()).startsWith('period,source_period,isrc'), csvRes.status);
      }
      const usage = await fetch(`${BASE}/v1/admin/royalty/periods/${per}/usage.csv`, { headers: { authorization: `Bearer ${S}` } });
      const usageText = (await usage.text()).replace(/^\uFEFF/, '');
      check('log SILM (CSV, kolom identik sheet "Log Pemakaian Musik")', usage.status === 200 && usageText.startsWith('No,Tanggal (YYYY-MM-DD),Waktu Mulai (HH:MM),Judul Lagu') && usageText.split('\n').length > 2, [usage.status, usageText.slice(0, 120)]);
      const xl = await fetch(`${BASE}/v1/admin/royalty/periods/${per}/lmkn.xlsx`, { headers: { authorization: `Bearer ${S}` } });
      const xb = Buffer.from(await xl.arrayBuffer());
      check('laporan LMKN (.xlsx template resmi terisi)', xl.status === 200 && xb.subarray(0, 2).toString() === 'PK' && (xl.headers.get('content-type') ?? '').includes('spreadsheetml') && xb.length > 5000, [xl.status, xl.headers.get('content-type'), xb.length]);
      const again = await call(S, 'POST', `/v1/admin/royalty/periods/${per}/publish`, {});
      check('terbit idempoten (tanpa jurnal ganda)', again.status === 200 && again.data?.status === 'PUBLISHED', again.status);
      const rep = await call(S, 'GET', '/v1/admin/reports/royalty');
      check('laporan layanan Royalti', rep.status === 200 && rep.data?.table?.rows?.some((r: any) => r.period === per), rep.status);
    }
  }

  // ---- Ruang berita /berita (Back Office → Konten → Berita, izin news.publish) ----
  console.log('\n▶ Ruang berita');
  {
    const opsNews = await call(OPS, 'GET', '/v1/admin/platform/news');
    check('Back Office berita butuh izin news.publish (OPS 403)', opsNews.status === 403, opsNews.status);
    const title = `Uji e2e berita ${Date.now()}`;
    const cr = await call(S, 'POST', '/v1/admin/platform/news', { category: 'Produk', content: { id: { title } } });
    const id = cr.data?.id as string;
    const slug = cr.data?.slug as string;
    check('Super Admin membuat draf (slug otomatis dari judul)', cr.status === 201 && cr.data?.status === 'draft' && /^uji-e2e-berita-\d+$/.test(slug ?? ''), [cr.status, cr.data?.slug, cr.data?.detail]);
    const hidden = await call(null, 'GET', `/v1/platform/news/${slug}`);
    check('draf tidak terlihat publik (404)', hidden.status === 404, hidden.status);
    const early = await call(S, 'POST', `/v1/admin/platform/news/${id}/publish`, {});
    check('terbit tanpa foto/isi ditolak (422)', early.status === 422, [early.status, early.data?.detail]);
    const body = Array.from({ length: 3 }, (_, i) => ({ p: `Paragraf ${i + 1} ` + 'kata '.repeat(150) }));
    const pa = await call(S, 'PATCH', `/v1/admin/platform/news/${id}`, {
      image_url: 'https://example.com/berita-e2e.jpg',
      featured: true,
      content: {
        id: { title, excerpt: 'Ringkasan uji', image_alt: 'Foto uji', body: [{ h: 'Subjudul' }, ...body, { quote: 'Kutipan uji', by: 'Tim RAVE' }] },
        en: { title: `E2E news test`, excerpt: '', image_alt: '', body: [] },
      },
    });
    check('lengkapi artikel (waktu baca dihitung server)', pa.status === 200 && pa.data?.read_min >= 2 && pa.data?.featured === true && pa.data?.has_en === false, [pa.status, pa.data?.read_min, pa.data?.detail]);
    const pub = await call(S, 'POST', `/v1/admin/platform/news/${id}/publish`, {});
    const pubList = await call(null, 'GET', '/v1/platform/news');
    const one = await call(null, 'GET', `/v1/platform/news/${slug}`);
    check('diterbitkan → tampil di daftar & halaman publik', pub.data?.status === 'published' && pubList.data?.data?.some((a: any) => a.slug === slug && a.featured) && one.status === 200 && one.data?.body?.length === 5, [pub.status, pub.data?.detail, one.status]);
    const enRes = await fetch(`${BASE}/v1/platform/news/${slug}`, { headers: { 'accept-language': 'en' } });
    const en = await enRes.json();
    check('versi EN memakai judul EN, bidang kosong fallback ke ID', en.title === 'E2E news test' && en.excerpt === 'Ringkasan uji', [en.title, en.excerpt]);
    // Feed aktivitas (tab Feed mobile): publik, berita tayang muncul, kategori menyaring, parameter rusak 400.
    const feedNews = await call(null, 'GET', '/v1/feed?category=news&limit=50');
    check('feed?category=news (tamu) memuat artikel tayang dengan bentuk item seragam', feedNews.status === 200 && feedNews.data?.data?.some((i: any) => i.kind === 'news' && i.target?.slug === slug && i.title === title && typeof i.occurred_at === 'string' && i.id === `news:${i.target.id}`), [feedNews.status, feedNews.data?.detail]);
    const feedAll = await call(null, 'GET', '/v1/feed?limit=50');
    check('feed (all) 200, terurut waktu menurun (di luar sematan live), kategori lain tak bocor ke ?category=events', feedAll.status === 200 && Array.isArray(feedAll.data?.data)
      && feedAll.data.data.filter((i: any) => !i.pinned).every((i: any, k: number, a: any[]) => k === 0 || a[k - 1].occurred_at >= i.occurred_at), [feedAll.status, feedAll.data?.detail]);
    const feedEv = await call(null, 'GET', '/v1/feed?category=events');
    check('feed?category=events hanya berisi event', feedEv.status === 200 && feedEv.data?.data?.every((i: any) => i.kind === 'event'), feedEv.status);
    const feedBad = await call(null, 'GET', '/v1/feed?category=musik');
    check('feed kategori tak dikenal → 400', feedBad.status === 400, feedBad.status);
    const del1 = await call(S, 'DELETE', `/v1/admin/platform/news/${id}`);
    check('artikel tayang tidak bisa dihapus (409)', del1.status === 409, del1.status);
    const future = new Date(Date.now() + 3 * 86400_000).toISOString();
    const sch = await call(S, 'POST', `/v1/admin/platform/news/${id}/publish`, { published_at: future });
    const schPub = await call(null, 'GET', `/v1/platform/news/${slug}`);
    check('dijadwalkan ke masa depan → status terjadwal & belum publik', sch.data?.status === 'scheduled' && schPub.status === 404, [sch.data?.status, schPub.status]);
    await call(S, 'POST', `/v1/admin/platform/news/${id}/publish`, {});
    const ar = await call(S, 'POST', `/v1/admin/platform/news/${id}/archive`, {});
    const arPub = await call(null, 'GET', `/v1/platform/news/${slug}`);
    check('diarsipkan → hilang dari publik, cerita utama dilepas', ar.data?.status === 'archived' && ar.data?.featured === false && arPub.status === 404, [ar.data?.status, arPub.status]);
    const del2 = await call(S, 'DELETE', `/v1/admin/platform/news/${id}`);
    const gone = await call(S, 'GET', `/v1/admin/platform/news/${id}`);
    check('arsip dihapus permanen', del2.status === 204 && gone.status === 404, [del2.status, gone.status]);
  }
}

// ---------------- Unduhan offline Premium (P-7, ADR-0004): iam ↔ catalog ↔ playback ----------------
console.log('\n▶ Unduhan offline Premium (perangkat, lisensi, berkas terenkripsi, pencabutan, laporan putar offline)');
{
  const { createHash, generateKeyPairSync } = await import('node:crypto');
  const SA = (await login(SEED.emails.superadmin)).access_token;
  const P = (await login(SEED.emails.premium)).access_token;
  let offlineReport: { deviceId: string; licenseId: string; t0: number } | null = null;
  const keyOf = () => (generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).publicKey.export({ format: 'der', type: 'spki' }) as Buffer).toString('base64');
  const off = await call(P, 'POST', '/v1/me/devices', { platform: 'desktop', name: 'E2E PC', public_key: keyOf() });
  check('offline: flag mati (default) → daftar perangkat 403 offline_disabled', off.status === 403 && off.data?.code === 'offline_disabled', [off.status, off.data?.code]);
  const pk = await call(null, 'GET', '/v1/offline/pubkey');
  check('offline: kunci publik lisensi Ed25519 publik', pk.status === 200 && pk.data?.alg === 'Ed25519' && /^[\w-]{43}$/.test(pk.data?.public_key ?? ''), pk.data);
  const on = await call(SA, 'PUT', '/v1/admin/platform/settings', { changes: { 'download.enabled': true, 'download.recheck_per_minute': 60 }, reason: 'uji e2e unduhan offline' });
  check('offline: Super Admin menyalakan download.enabled', on.status === 200, [on.status, on.data?.detail]);
  await new Promise((r) => setTimeout(r, 2000)); // propagasi pengaturan ke iam/catalog/playback
  try {
    const devKey = keyOf();
    const dev = await call(P, 'POST', '/v1/me/devices', { platform: 'desktop', name: 'E2E PC', public_key: devKey });
    check('offline: Premium mendaftarkan perangkat (201)', dev.status === 201 && !!dev.data?.id, [dev.status, dev.data?.detail]);
    const fanDev = await call(fan.access_token, 'POST', '/v1/me/devices', { platform: 'android', name: 'E2E Gratis', public_key: keyOf() });
    check('offline: pengguna Gratis tidak bisa mendaftarkan perangkat → 403 premium_required', fanDev.status === 403 && fanDev.data?.code === 'premium_required', [fanDev.status, fanDev.data?.code]);
    const extra: string[] = [];
    let limited: any = null;
    for (let i = 0; i < 10 && !limited; i++) {
      const r = await call(P, 'POST', '/v1/me/devices', { platform: 'android', name: `E2E ${i}`, public_key: keyOf() });
      if (r.status === 201) extra.push(r.data.id);
      else limited = r;
    }
    check('offline: melebihi batas perangkat → 409 device_limit + daftar', limited?.status === 409 && limited.data?.code === 'device_limit' && Array.isArray(limited.data?.devices), [limited?.status, limited?.data?.code]);
    for (const id of extra) await call(P, 'DELETE', `/v1/me/devices/${id}`);
    const fanLic = await call(fan.access_token, 'POST', '/v1/offline/licenses', { device_id: dev.data?.id, track_id: offlineTrackId ?? dev.data?.id });
    check('offline: pengguna Gratis → 403 premium_required', fanLic.status === 403 && fanLic.data?.code === 'premium_required', [fanLic.status, fanLic.data?.code]);
    if (offlineTrackId) {
      const lic = await until(() => call(P, 'POST', '/v1/offline/licenses', { device_id: dev.data?.id, track_id: offlineTrackId }), (r) => r.status !== 202, 60_000, 1500);
      check('offline: Premium menerima lisensi (201) setelah artefak disiapkan', lic.status === 201 && lic.data?.license?.alg === 'Ed25519' && !!lic.data?.download?.url, [lic.status, lic.data?.code ?? lic.data?.detail]);
      if (lic.status === 201) {
        const f = await fetch(BASE + lic.data.download.url);
        const buf = Buffer.from(await f.arrayBuffer());
        check('offline: berkas RAVEOFL1 terunduh & SHA-256 cocok', f.status === 200 && buf.subarray(0, 8).toString() === 'RAVEOFL1' && createHash('sha256').update(buf).digest('hex') === lic.data.download.sha256, [f.status, buf.length]);
        const unsigned = await fetch(BASE + lic.data.download.url.split('?')[0]);
        check('offline: berkas tanpa tanda tangan → 403', unsigned.status === 403, unsigned.status);
        const again = await call(P, 'POST', '/v1/offline/licenses', { device_id: dev.data?.id, track_id: offlineTrackId });
        check('offline: permintaan ulang idempoten (200, lisensi sama)', again.status === 200 && again.data?.id === lic.data.id, [again.status]);
        // Laporan putar offline (T6): idempoten per (device_id, seq), tumpang tindih ditolak, played_ms dipangkas ke durasi.
        const iso = (t: number) => new Date(t).toISOString();
        // Putar harus setelah lisensi terbit (lebih awal → before_license); jalur dibuat rapat agar semuanya sebelum pencabutan.
        const t0 = Date.parse(lic.data.issued_at) + 1000;
        const play = (seq: number, at: number, played_ms: number) => ({ seq, license_id: lic.data.id, track_id: offlineTrackId, started_at: iso(at), played_ms });
        const batch = { device_id: dev.data?.id, plays: [play(1, t0, 60_000), play(2, t0 + 2000, 5000)] }; // [t0, t0+8s) & beririsan
        const rep = await call(P, 'POST', '/v1/events/offline-plays', batch);
        check(
          'offline-plays: putar sah diterima (played_ms dipangkas ke durasi 3 dtk + 5 dtk), putar tumpang tindih → overlap',
          rep.status === 200 && rep.data?.results?.[0]?.status === 'accepted' && rep.data.results[0].played_ms === 8000 && rep.data.results[1]?.reason === 'overlap',
          [rep.status, rep.data?.results ?? rep.data?.detail],
        );
        const rep2 = await call(P, 'POST', '/v1/events/offline-plays', batch);
        check('offline-plays: kirim ulang batch yang sama → semua duplicate', rep2.status === 200 && rep2.data?.duplicate === 2 && rep2.data?.accepted === 0, rep2.data?.results);
        // Batch paralel satu akun: yang kalah kunci dijawab 429 rate_limited + Retry-After → klien mengirim ulang.
        let saw429 = false;
        const report = async (body: object) => {
          for (let i = 0; i < 20; i++) {
            const r = await call(P, 'POST', '/v1/events/offline-plays', body);
            if (r.status !== 429) return r;
            saw429 = saw429 || (r.data?.code === 'rate_limited' && r.data?.retry_after_s > 0);
            await new Promise((ok) => setTimeout(ok, 200));
          }
          return call(P, 'POST', '/v1/events/offline-plays', body);
        };
        const par = await Promise.all([
          report({ device_id: dev.data?.id, plays: [play(3, t0 + 9000, 2000)] }),
          report({ device_id: dev.data?.id, plays: [play(4, t0 + 9500, 2000)] }),
        ]);
        const parSt = par.map((r) => r.data?.results?.[0]?.reason ?? r.data?.results?.[0]?.status).sort().join();
        check('offline-plays: dua laporan paralel yang tumpang tindih → tepat satu diterima (yang kalah kunci: 429 lalu kirim ulang)', parSt === 'accepted,overlap', [parSt, saw429]);
        const foreign = await call(fan.access_token, 'POST', '/v1/events/offline-plays', { device_id: dev.data?.id, plays: [play(9, t0, 6000)] });
        check('offline-plays: perangkat milik akun lain → 404 device_not_found', foreign.status === 404 && foreign.data?.code === 'device_not_found', [foreign.status, foreign.data?.code]);
        const wait = t0 + 16_000 - Date.now(); // pencabutan sesudah semua putar uji (t0 … t0+15 dtk)
        if (wait > 0) await new Promise((r) => setTimeout(r, wait));
        await call(P, 'DELETE', `/v1/me/devices/${dev.data?.id}`);
        const rc = await until(() => call(P, 'POST', '/v1/offline/recheck', { device_id: dev.data?.id, license_ids: [lic.data.id] }), (r) => r.data?.revoked?.length === 1, 15_000, 500);
        check('offline: perangkat dicabut → recheck melaporkan REVOKED (DEVICE_REVOKED)', rc.data?.revoked?.[0]?.reason === 'DEVICE_REVOKED', rc.data);
        const rereg = await call(P, 'POST', '/v1/me/devices', { platform: 'desktop', name: 'E2E PC', public_key: devKey });
        check('offline: kunci perangkat yang baru dicabut tidak bisa didaftarkan ulang → 403 device_revoked', rereg.status === 403 && rereg.data?.code === 'device_revoked' && rereg.data?.retry_after_s > 0, [rereg.status, rereg.data?.code]);
        const late = await call(P, 'POST', '/v1/events/offline-plays', { device_id: dev.data?.id, plays: [play(5, t0 + 12_000, 1000), play(6, Date.now(), 1000)] });
        const lateSt = (late.data?.results ?? []).map((r: any) => r.reason ?? r.status);
        check(
          'offline-plays: perangkat dicabut — putar SEBELUM pencabutan tetap diterima, sesudahnya ditolak',
          late.status === 200 && lateSt[0] === 'accepted' && ['after_device_revoked', 'after_license'].includes(lateSt[1]),
          [late.status, lateSt],
        );
        offlineReport = { deviceId: dev.data?.id, licenseId: lic.data.id, t0 };
      }
    } else {
      await call(P, 'DELETE', `/v1/me/devices/${dev.data?.id}`);
    }
  } finally {
    await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['download.enabled', 'download.recheck_per_minute'], reason: 'selesai uji e2e unduhan offline' });
  }
  // Fitur dimatikan lagi: laporan putar dari lisensi yang sah TETAP diterima (dibayar ke artis — ADR-0004).
  if (offlineReport && offlineTrackId) {
    await new Promise((r) => setTimeout(r, 2000)); // propagasi pengaturan
    const r = await call(P, 'POST', '/v1/events/offline-plays', {
      device_id: offlineReport.deviceId,
      plays: [{ seq: 7, license_id: offlineReport.licenseId, track_id: offlineTrackId, started_at: new Date(offlineReport.t0 + 14_000).toISOString(), played_ms: 1000 }],
    });
    check('offline-plays: download.enabled mati → laporan putar sah tetap diterima', r.status === 200 && r.data?.results?.[0]?.status === 'accepted', [r.status, r.data?.results ?? r.data?.detail]);
    // Akun ditangguhkan → seluruh batch 403 account_suspended (tidak final: dikirim ulang setelah dipulihkan diterima).
    const play8 = { device_id: offlineReport.deviceId, plays: [{ seq: 8, license_id: offlineReport.licenseId, track_id: offlineTrackId, started_at: new Date(offlineReport.t0 + 15_000).toISOString(), played_ms: 500 }] };
    try {
      const sus = await call(SA, 'PATCH', `/v1/admin/iam/users/${SEED.users.premium}`, { suspended: true, reason: 'uji e2e laporan putar offline' });
      check('offline-plays: Super Admin menangguhkan akun uji', sus.status === 200, [sus.status, sus.data?.detail]);
      const blocked = await call(P, 'POST', '/v1/events/offline-plays', play8);
      check('offline-plays: akun ditangguhkan → 403 account_suspended untuk seluruh batch', blocked.status === 403 && blocked.data?.code === 'account_suspended', [blocked.status, blocked.data?.code]);
    } finally {
      await call(SA, 'PATCH', `/v1/admin/iam/users/${SEED.users.premium}`, { suspended: false, reason: 'selesai uji e2e laporan putar offline' });
    }
    const restored = await call(P, 'POST', '/v1/events/offline-plays', play8);
    check('offline-plays: akun dipulihkan → seq yang sama diterima (penolakan sebelumnya tidak final & tidak disimpan)', restored.status === 200 && restored.data?.results?.[0]?.status === 'accepted', [restored.status, restored.data?.results ?? restored.data?.detail]);
  }
  // Laporan Super Admin (playback mengagregasi iam + catalog); flag mati tetap laporan valid.
  const dlRep = await call(SA, 'GET', '/v1/admin/reports/downloads');
  const kv = (id: string) => dlRep.data?.kpis?.find((k: any) => k.label?.id === id)?.value;
  check(
    'laporan Unduhan offline: KPI lintas service, deret 14 hari, tabel konten teratas',
    dlRep.status === 200 &&
      dlRep.data?.series?.points?.length === 14 &&
      typeof kv('Perangkat aktif') === 'number' &&
      typeof kv('Artefak siap') === 'number' &&
      (!offlineReport || (kv('Lisensi baru (30 hari)') >= 1 && kv('Putar offline diterima (30 hari)') >= 1 && kv('Dicabut: perangkat dicabut') >= 1 && dlRep.data?.table?.rows?.length >= 1)),
    [dlRep.status, dlRep.data?.kpis?.map((k: any) => [k.label?.id, k.value])],
  );
  const dlRepFan = await call(P, 'GET', '/v1/admin/reports/downloads');
  check('laporan Unduhan offline: bukan Super Admin → 403', dlRepFan.status === 403, dlRepFan.status);
}

// ---------------- M3 (P-7): peran anggota manajemen di org artis kelolaan mengikuti peran di manajemen ----------------
console.log('\n▶ Jalur manajemen → org artis: peran efektif (M3)');
{
  const MO = (await login(SEED.emails.manager)).access_token; // OWNER Nada Manajemen
  const mgmtOrg = SEED.orgs.nadaManagement;
  const artistOrg = SEED.orgs.senjaArtist;
  const claimOf = async (tok: string) => ((await call(tok, 'GET', '/v1/me')).data?.orgs ?? []).find((o: any) => o.id === artistOrg)?.role;
  check('M3: OWNER manajemen → klaim ADMIN di org artis kelolaan', (await claimOf(MO)) === 'ADMIN');
  if (offlineTrackId) {
    const ok = await call(MO, 'PATCH', `/v1/studio/tracks/${offlineTrackId}`, { offline_allowed: true });
    check('M3: OWNER manajemen boleh mengubah offline_allowed artis kelolaan (200)', ok.status === 200, [ok.status, ok.data?.detail]);
  }
  const okPro = await call(MO, 'DELETE', `/v1/pro/orgs/${artistOrg}/scheduled-change`);
  check('M3: OWNER manajemen boleh mengelola RAVE Pro artis kelolaan (200)', okPro.status === 200, [okPro.status, okPro.data?.detail]);
  for (const [role, want] of [
    ['VIEWER', 'VIEWER'],
    ['FINANCE', 'VIEWER'],
  ] as const) {
    const email = `e2e-mgmt-${role.toLowerCase()}-${Date.now()}@rave.test`;
    const inv = await call(MO, 'POST', `/v1/orgs/${mgmtOrg}/members`, { email, role });
    check(`M3: OWNER manajemen mengundang ${role} (201)`, inv.status === 201, [inv.status, inv.data?.detail]);
    const T = (await login(email)).access_token;
    check(`M3: ${role} manajemen → klaim ${want} di org artis kelolaan (bukan ADMIN)`, (await claimOf(T)) === want, await claimOf(T));
    if (offlineTrackId) {
      const r = await call(T, 'PATCH', `/v1/studio/tracks/${offlineTrackId}`, { offline_allowed: false });
      check(`M3: ${role} manajemen tidak bisa mematikan offline_allowed (403)`, r.status === 403, [r.status, r.data?.detail]);
    }
    const pro = await call(T, 'DELETE', `/v1/pro/orgs/${artistOrg}/scheduled-change`);
    check(`M3: ${role} manajemen tidak bisa mengelola RAVE Pro org artis (403)`, pro.status === 403, [pro.status, pro.data?.detail]);
    const pay = await call(T, 'POST', '/v1/finance/payouts', { party_id: artistOrg, amount: 100_000, bank_account: { bank: 'BCA', number: '5555666677', holder: 'Penyusup' } }, true);
    check(`M3: ${role} manajemen tidak bisa menarik dana wallet artis (403 bukan anggota berwenang)`, pay.status === 403 && !/Verifikasi akun/.test(pay.data?.detail ?? ''), [pay.status, pay.data?.detail]);
  }
  // #16: hapus anggota org — OWNER tak bisa dihapus, anggota biasa bisa; sesi (refresh) anggota dicabut.
  const roster = await call(MO, 'GET', `/v1/orgs/${mgmtOrg}`);
  const owner = roster.data?.members?.find((m: any) => m.role === 'OWNER');
  const finMember = roster.data?.members?.find((m: any) => /e2e-mgmt-finance/.test(m.email ?? ''));
  const rmOwner = await call(MO, 'DELETE', `/v1/orgs/${mgmtOrg}/members/${owner?.user_id}`);
  check('#16: OWNER org tidak dapat dihapus (403)', rmOwner.status === 403, [rmOwner.status, rmOwner.data?.detail]);
  const rmFin = await call(MO, 'DELETE', `/v1/orgs/${mgmtOrg}/members/${finMember?.user_id}`);
  check('#16: OWNER menghapus anggota FINANCE (200)', rmFin.status === 200 && rmFin.data?.removed === true, [rmFin.status, rmFin.data]);
  const after = await call(MO, 'GET', `/v1/orgs/${mgmtOrg}`);
  check('#16: anggota yang dihapus hilang dari daftar', !after.data?.members?.some((m: any) => m.user_id === finMember?.user_id), after.data?.members?.length);
  const rmAgain = await call(MO, 'DELETE', `/v1/orgs/${mgmtOrg}/members/${finMember?.user_id}`);
  check('#16: hapus anggota yang sudah tidak ada → 404', rmAgain.status === 404, rmAgain.status);
}

// ---------------- Langganan Premium (B2C): checkout prabayar, masa coba, pelajar, Duo, hentikan perpanjangan ----------------
console.log('\n▶ Langganan Premium (B2C)');
{
  const ts = Date.now();
  const SA = (await login(SEED.emails.superadmin)).access_token;
  const OPSP = (await login(SEED.emails.admin)).access_token; // OPS: finance.view, tanpa membership.verify
  const setP = (changes: Record<string, unknown>, reason: string) => call(SA, 'PUT', '/v1/admin/platform/settings', { changes, reason });
  const me = async (tok: string) => (await call(tok, 'GET', '/v1/me')).data;
  const payInvoice = async (tok: string, inv: any) => {
    const co = await call(tok, 'POST', `/v1/finance/invoices/${inv.id}/checkout`, {});
    const sp = await call(tok, 'POST', `/v1/finance/invoices/${inv.id}/simulate-pay`, { method: 'QRIS' }, true);
    return { co, sp };
  };
  // Kembalikan pengaturan bila run sebelumnya terhenti di tengah (DB dev non-isolasi).
  await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['subscription.enabled'], reason: 'awal uji e2e Premium' });

  const plans = await call(null, 'GET', '/v1/premium/plans');
  const ind = plans.data?.plans?.find((p: any) => p.plan === 'INDIVIDUAL');
  const stu = plans.data?.plans?.find((p: any) => p.plan === 'STUDENT');
  const duo = plans.data?.plans?.find((p: any) => p.plan === 'DUO');
  check(
    'paket publik: Individu/Pelajar/Duo, harga termasuk PPN, tahunan diskon, DPP + PPN = total',
    plans.status === 200 && plans.data?.enabled === false && ind?.monthly > 0 && ind.yearly < ind.monthly * 12 && duo?.seats === 2 && stu?.requires_student_verification === true &&
      plans.data.plans.every((p: any) => p.quotes.MONTHLY.dpp + p.quotes.MONTHLY.ppn === p.monthly && p.quotes.YEARLY.dpp + p.quotes.YEARLY.ppn === p.yearly) && plans.data.eligibility === null,
    plans.data,
  );

  const A = await login(`e2e-prem-a-${ts}@rave.test`);
  const TA = A.access_token;
  const closed = await call(TA, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'MONTHLY' }, true);
  const closedTrial = await call(TA, 'POST', '/v1/premium/trial', {});
  check('pembelian Premium ditutup (subscription.enabled mati) → checkout & masa coba 409', closed.status === 409 && closed.data?.code === 'PREMIUM_CLOSED' && closedTrial.status === 409, [closed.status, closed.data, closedTrial.status]);
  const open = await setP({ 'subscription.enabled': true }, 'uji e2e Premium');
  check('Super Admin membuka pembelian Premium', open.status === 200, open.status);

  const elig = await until(() => call(TA, 'GET', '/v1/premium/plans'), (r) => r.data?.enabled === true, 15000, 500);
  check('kelayakan pengguna baru: masa coba tersedia, bisa checkout, belum pelajar', elig.data?.eligibility?.trial_available === true && elig.data.eligibility.can_checkout === true && elig.data.eligibility.student?.verified === false, elig.data?.eligibility);
  const noKey = await call(TA, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'MONTHLY' });
  check('checkout tanpa Idempotency-Key → 400', noKey.status === 400, noKey.status);
  const key = crypto.randomUUID();
  const coRaw = (k: string) =>
    fetch(`${BASE}/v1/premium/checkout`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${TA}`, 'idempotency-key': k }, body: JSON.stringify({ plan: 'INDIVIDUAL', cycle: 'MONTHLY' }) }).then(async (r) => ({ status: r.status, replay: r.headers.get('idempotent-replayed'), data: await r.json() }));
  const [c1, c2] = await Promise.all([coRaw(key), coRaw(key)]);
  const c3 = await call(TA, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'MONTHLY' }, true);
  const inv = c1.data?.invoice;
  check(
    'checkout Individu bulanan → invoice SUBSCRIPTION (kunci sama paralel = satu pesanan; klik ulang = pesanan menunggu yang sama)',
    c1.status === 201 && c2.data?.invoice?.id === inv?.id && c3.status === 200 && c3.data?.invoice?.id === inv?.id && inv?.purpose === 'SUBSCRIPTION' && Number(inv.amount) === ind.monthly && c1.data.order.dpp + c1.data.order.ppn === ind.monthly,
    [c1.status, c2.status, c2.replay, c3.status, inv],
  );
  const stuNo = await call(TA, 'POST', '/v1/premium/checkout', { plan: 'STUDENT', cycle: 'MONTHLY' }, true);
  check('checkout Pelajar tanpa verifikasi → 422 STUDENT_VERIFICATION_REQUIRED', stuNo.status === 422 && stuNo.data?.code === 'STUDENT_VERIFICATION_REQUIRED', [stuNo.status, stuNo.data]);
  const { co, sp } = await payInvoice(TA, inv);
  check('bayar (sandbox): halaman bayar simulasi → invoice PAID', co.data?.provider === 'sandbox' && sp.status === 200 && sp.data?.status === 'PAID', [co.data, sp.status, sp.data?.status]);
  const meA = await until(() => me(TA), (m) => m?.member_type === 'INDIVIDUAL' && m?.premium === true, 20000, 1000);
  check('lunas → iam: member Individu aktif ±1 bulan (sumber SUBSCRIPTION)', meA?.member_source === 'SUBSCRIPTION' && new Date(meA.member_until).getTime() > Date.now() + 27 * 86_400_000, meA && [meA.member_type, meA.member_until, meA.member_source]);
  const stA = await until(() => call(TA, 'GET', '/v1/premium/me'), (r) => !!r.data?.subscription?.current_period_end, 20000, 1000);
  check(
    'langganan ACTIVE, akhir periode = masa member iam, riwayat tagihan PAID dengan masa',
    stA.data?.subscription?.status === 'ACTIVE' && stA.data.subscription.auto_renew === true && stA.data.subscription.current_period_end === new Date(meA.member_until).toISOString() && stA.data.orders?.[0]?.status === 'PAID' && !!stA.data.orders[0].period_end,
    stA.data,
  );
  const hist = await call(TA, 'GET', '/v1/premium/orders');
  check('riwayat tagihan pengguna', hist.status === 200 && hist.data?.data?.length === 1 && hist.data.data[0].invoice?.status === 'PAID', hist.data);
  {
    const oid = hist.data?.data?.[0]?.id;
    const own = await pdfGet(TA, `/v1/premium/orders/${oid}/invoice.pdf`, 'en');
    check('invoice PDF Premium: pemilik → 200 application/pdf (attachment, no-store)', own.status === 200 && own.type.startsWith('application/pdf') && own.isPdf && /^attachment; filename="INV-PRM-\d{6}-[0-9A-F]{8}\.pdf"$/.test(own.disp) && own.cache.includes('no-store'), own);
    const other = await login(`e2e-prem-inv-${ts}@rave.test`);
    const nope = await pdfGet(other.access_token, `/v1/premium/orders/${oid}/invoice.pdf`);
    const anon = await pdfGet(null, `/v1/premium/orders/${oid}/invoice.pdf`);
    const unk = await pdfGet(TA, `/v1/premium/orders/${crypto.randomUUID()}/invoice.pdf`);
    check('invoice PDF Premium: pengguna lain / ID tak dikenal → 404, anonim → 401', nope.status === 404 && unk.status === 404 && anon.status === 401, [nope.status, unk.status, anon.status]);
    const adm = await pdfGet(SA, `/v1/admin/premium/orders/${oid}/invoice.pdf`);
    check('invoice PDF Premium: back office (finance) → 200', adm.status === 200 && adm.isPdf, adm);
  }
  const reconP = await call(SA, 'GET', '/v1/admin/finance/reconciliation');
  check('ledger seimbang setelah pembayaran Premium (DPP + PPN keluaran)', reconP.data?.balanced === true, reconP.data && { d: reconP.data.total_debit, c: reconP.data.total_credit });
  const trialPaid = await call(TA, 'POST', '/v1/premium/trial', {});
  check('masa coba ditolak untuk pelanggan berbayar (409)', trialPaid.status === 409, [trialPaid.status, trialPaid.data?.detail]);
  const same = await call(TA, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'MONTHLY' }, true);
  check('paket yang sama saat aktif → 409 PLAN_CURRENT', same.status === 409 && same.data?.code === 'PLAN_CURRENT', [same.status, same.data]);
  const sch = await call(TA, 'POST', '/v1/premium/checkout', { plan: 'DUO', cycle: 'YEARLY' }, true);
  check('ganti paket saat aktif → dijadwalkan ke periode berikut (tanpa tagihan)', sch.status === 200 && sch.data?.scheduled === true && sch.data?.subscription?.next_plan === 'DUO' && sch.data.subscription.plan === 'INDIVIDUAL' && sch.data.invoice === null, sch.data);
  const unsch = await call(TA, 'DELETE', '/v1/premium/scheduled-change');
  check('jadwal ganti paket dibatalkan', unsch.data?.subscription?.next_plan === null, unsch.data?.subscription);
  const stop = await call(TA, 'POST', '/v1/premium/cancel', { reason: 'uji e2e' });
  check('hentikan perpanjangan: akses tetap sampai akhir periode', stop.status === 200 && stop.data?.subscription?.cancel_at_period_end === true && stop.data.subscription.entitled === true, stop.data?.subscription);
  const meStop = await me(TA);
  check('hentikan perpanjangan tidak mencabut Premium yang sudah dibayar', meStop?.premium === true && meStop.member_type === 'INDIVIDUAL', meStop?.member_type);
  const res = await call(TA, 'POST', '/v1/premium/resume', {});
  check('lanjutkan perpanjangan', res.status === 200 && res.data?.subscription?.auto_renew === true && res.data.subscription.cancel_at_period_end === false, res.data?.subscription);
  const nA = await until(() => call(TA, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'RAVE Premium Individu aktif'), 15000, 1000);
  check('notifikasi "RAVE Premium Individu aktif"', nA.data?.data?.some((n: any) => n.title === 'RAVE Premium Individu aktif'));

  // ---- Masa coba ----
  const B = await login(`e2e-prem-b-${ts}@rave.test`);
  const tr = await call(B.access_token, 'POST', '/v1/premium/trial', {});
  const meB = await until(() => me(B.access_token), (m) => m?.member_source === 'TRIAL', 10000, 500);
  check('masa coba: Individu gratis N hari, tanpa tagihan', tr.status === 201 && meB?.member_type === 'INDIVIDUAL' && meB.premium === true && Math.abs(new Date(meB.member_until).getTime() - Date.now() - plans.data.trial_days * 86_400_000) < 120_000, [tr.status, tr.data, meB?.member_until]);
  const tr2 = await call(B.access_token, 'POST', '/v1/premium/trial', {});
  check('masa coba hanya sekali per akun (409)', tr2.status === 409 && tr2.data?.code === 'TRIAL_UNAVAILABLE', [tr2.status, tr2.data]);
  const trB = await call(B.access_token, 'GET', '/v1/premium/me');
  check('status: masa coba terpakai, belum ada langganan berbayar', trB.data?.trial?.used === true && trB.data.subscription === null && trB.data.membership?.member_source === 'TRIAL', trB.data);

  // ---- Pelajar ----
  const Cu = await login(`e2e-prem-c-${ts}@rave.test`);
  const TC = Cu.access_token;
  const png = pngSquare(64).toString('base64');
  const badDoc = await call(TC, 'POST', '/v1/premium/student', { institution: 'Universitas E2E', document: { content_type: 'application/pdf', data_base64: png } });
  check('bukti pelajar: isi berkas harus sesuai jenisnya (422)', badDoc.status === 422, [badDoc.status, badDoc.data?.detail]);
  const sub1 = await call(TC, 'POST', '/v1/premium/student', { institution: 'Universitas E2E', document: { content_type: 'image/png', data_base64: png } });
  check('ajukan verifikasi pelajar (PENDING)', sub1.status === 201 && sub1.data?.status === 'PENDING', [sub1.status, sub1.data]);
  const dupSub = await call(TC, 'POST', '/v1/premium/student', { institution: 'Universitas E2E', document: { content_type: 'image/png', data_base64: png } });
  check('satu pengajuan menunggu per akun (409)', dupSub.status === 409, dupSub.status);
  const stuPend = await call(TC, 'POST', '/v1/premium/checkout', { plan: 'STUDENT', cycle: 'MONTHLY' }, true);
  check('checkout Pelajar saat verifikasi menunggu → 422', stuPend.status === 422 && stuPend.data?.code === 'STUDENT_VERIFICATION_REQUIRED', stuPend.status);
  const opsQ = await call(OPSP, 'GET', '/v1/admin/premium/student-verifications');
  check('antrean pelajar butuh izin membership.verify (OPS 403)', opsQ.status === 403, opsQ.status);
  const q1 = await call(SA, 'GET', '/v1/admin/premium/student-verifications?status=PENDING');
  const row1 = q1.data?.data?.find((r: any) => r.id === sub1.data?.id);
  check('Super Admin melihat antrean pelajar (bukti tersedia)', q1.status === 200 && row1?.has_document === true && row1.institution === 'Universitas E2E', row1);
  const doc = await fetch(`${BASE}/v1/admin/premium/student-verifications/${sub1.data?.id}/document`, { headers: { authorization: `Bearer ${SA}` } });
  check('bukti dibuka admin berizin: PNG, tidak di-cache', doc.status === 200 && !!doc.headers.get('content-type')?.startsWith('image/png') && /no-store/.test(doc.headers.get('cache-control') ?? ''), [doc.status, doc.headers.get('content-type')]);
  const docFan = await fetch(`${BASE}/v1/admin/premium/student-verifications/${sub1.data?.id}/document`, { headers: { authorization: `Bearer ${TC}` } });
  check('bukti tidak bisa dibuka pengguna biasa (403)', docFan.status === 403, docFan.status);
  const rejNo = await call(SA, 'POST', `/v1/admin/premium/student-verifications/${sub1.data?.id}/decision`, { approve: false });
  check('penolakan wajib beralasan (400)', rejNo.status === 400, rejNo.status);
  const rej = await call(SA, 'POST', `/v1/admin/premium/student-verifications/${sub1.data?.id}/decision`, { approve: false, reason: 'Foto kartu tidak terbaca' });
  const docGone = await fetch(`${BASE}/v1/admin/premium/student-verifications/${sub1.data?.id}/document`, { headers: { authorization: `Bearer ${SA}` } });
  const stC = await call(TC, 'GET', '/v1/premium/student');
  check('ditolak dengan alasan → bukti dihapus (410), pengguna melihat alasan', rej.status === 200 && rej.data?.status === 'REJECTED' && docGone.status === 410 && stC.data?.status === 'REJECTED' && stC.data.rejection_reason === 'Foto kartu tidak terbaca', [rej.status, docGone.status, stC.data]);
  const sub2 = await call(TC, 'POST', '/v1/premium/student', { institution: 'Universitas E2E', document: { content_type: 'image/png', data_base64: png } });
  const appr = await call(SA, 'POST', `/v1/admin/premium/student-verifications/${sub2.data?.id}/decision`, { approve: true });
  const stC2 = await call(TC, 'GET', '/v1/premium/student');
  check('ajukan ulang → disetujui: berlaku N bulan', appr.status === 200 && appr.data?.status === 'APPROVED' && stC2.data?.verified === true && new Date(stC2.data.valid_until).getTime() > Date.now() + 300 * 86_400_000, [appr.status, stC2.data]);
  const coC = await call(TC, 'POST', '/v1/premium/checkout', { plan: 'STUDENT', cycle: 'MONTHLY' }, true);
  check('checkout Pelajar setelah terverifikasi → invoice harga Pelajar', coC.status === 201 && Number(coC.data?.invoice?.amount) === stu.monthly, [coC.status, coC.data?.invoice]);
  await payInvoice(TC, coC.data?.invoice);
  const meC = await until(() => me(TC), (m) => m?.member_type === 'STUDENT', 20000, 1000);
  check('lunas → member Pelajar aktif', meC?.member_type === 'STUDENT' && meC.premium === true, meC?.member_type);

  // ---- Duo ----
  const Du = await login(`e2e-prem-d-${ts}@rave.test`);
  const TD = Du.access_token;
  const Eemail = `e2e-prem-e-${ts}@rave.test`;
  const Eu = await login(Eemail);
  const TE = Eu.access_token;
  const Fu = await login(`e2e-prem-f-${ts}@rave.test`);
  const inviteNoDuo = await call(TD, 'POST', '/v1/premium/duo/invite', { email: Eemail });
  check('undang Duo tanpa paket Duo → 409', inviteNoDuo.status === 409 && inviteNoDuo.data?.code === 'DUO_OWNER_REQUIRED', inviteNoDuo.status);
  const coD = await call(TD, 'POST', '/v1/premium/checkout', { plan: 'DUO', cycle: 'YEARLY' }, true);
  check('checkout Duo tahunan → invoice harga Duo tahunan', coD.status === 201 && Number(coD.data?.invoice?.amount) === duo.yearly, [coD.status, coD.data?.invoice?.amount]);
  await payInvoice(TD, coD.data?.invoice);
  const meD = await until(() => me(TD), (m) => m?.member_type === 'DUO', 20000, 1000);
  check('lunas → pemilik Duo aktif ±1 tahun', meD?.member_type === 'DUO' && new Date(meD.member_until).getTime() > Date.now() + 360 * 86_400_000, meD?.member_until);
  const invE = await call(TD, 'POST', '/v1/premium/duo/invite', { email: Eemail.toUpperCase() });
  check('pemilik Duo mengundang 1 email', invE.status === 201 && invE.data?.pending_invite?.email === Eemail && invE.data.role === 'OWNER', [invE.status, invE.data]);
  const eDuo = await until(() => call(TE, 'GET', '/v1/premium/duo'), (r) => r.data?.invitations?.length > 0, 5000, 500);
  const inviteId = eDuo.data?.invitations?.[0]?.id;
  const fAcc = await call(Fu.access_token, 'POST', `/v1/premium/duo/invites/${inviteId}/accept`, {});
  check('undangan hanya bisa diterima pemilik email (403)', fAcc.status === 403, fAcc.status);
  const aAcc = await call(TA, 'POST', `/v1/premium/duo/invites/${inviteId}/accept`, {});
  check('undangan untuk email lain ditolak walau akun Premium (403)', aAcc.status === 403, aAcc.status);
  const eAcc = await call(TE, 'POST', `/v1/premium/duo/invites/${inviteId}/accept`, {});
  const meE = await me(TE);
  check('penerima menerima → member Duo mengikuti masa pemilik', eAcc.status === 200 && eAcc.data?.role === 'MEMBER' && meE?.member_type === 'DUO' && meE.member_source === 'DUO' && meE.member_until === meD.member_until, [eAcc.status, eAcc.data, meE?.member_until, meD?.member_until]);
  const dDuo = await call(TD, 'GET', '/v1/premium/duo');
  check('pemilik melihat anggota Duo (email disamarkan), tidak bisa mengundang lagi', dDuo.data?.member?.user_id === Eu.user.id && dDuo.data.can_invite === false && /\*/.test(dDuo.data.member.email ?? ''), dDuo.data);
  const eCo = await call(TE, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'MONTHLY' }, true);
  check('anggota Duo tidak bisa checkout sendiri sebelum keluar (409 DUO_MEMBER)', eCo.status === 409 && eCo.data?.code === 'DUO_MEMBER', [eCo.status, eCo.data]);
  const rev = await call(TD, 'DELETE', '/v1/premium/duo/member');
  const meE2 = await me(TE);
  check('pemilik mencabut anggota → anggota kembali FREE', rev.status === 200 && rev.data?.member === null && meE2?.member_type === 'FREE' && meE2.premium === false, [rev.status, meE2?.member_type]);
  const inv2 = await call(TD, 'POST', '/v1/premium/duo/invite', { email: Eemail });
  const inviteId2 = inv2.data?.pending_invite?.id;
  const eAcc2 = await call(TE, 'POST', `/v1/premium/duo/invites/${inviteId2}/accept`, {});
  const leave = await call(TE, 'POST', '/v1/premium/duo/leave', {});
  const meE3 = await me(TE);
  check('anggota menerima lagi lalu keluar sendiri → FREE', eAcc2.status === 200 && leave.status === 200 && leave.data?.role === null && meE3?.member_type === 'FREE', [eAcc2.status, leave.status, meE3?.member_type]);
  const nD = await until(() => call(TD, 'GET', '/v1/notifications'), (r) => r.data?.data?.some((n: any) => n.title === 'Anggota keluar dari Duo'), 15000, 1000);
  check('pemilik Duo menerima notifikasi anggota keluar', nD.data?.data?.some((n: any) => n.title === 'Anggota keluar dari Duo'));

  // ---- Back Office & laporan ----
  const admList = await call(OPSP, 'GET', '/v1/admin/premium/subscriptions?status=ACTIVE');
  check('Back Office: daftar langganan + ringkasan MRR (finance.view)', admList.status === 200 && admList.data?.summary?.active >= 3 && admList.data.summary.mrr > 0 && admList.data.data.some((r: any) => r.user_id === A.user.id && r.email === A.user.email), [admList.status, admList.data?.summary]);
  const admDuo = await call(OPSP, 'GET', '/v1/admin/premium/subscriptions?plan=DUO');
  check('filter paket Duo', admDuo.data?.data?.length >= 1 && admDuo.data.data.every((r: any) => r.plan === 'DUO'), admDuo.data?.data?.map((r: any) => r.plan));
  const admUser = await call(OPSP, 'GET', `/v1/admin/premium/users/${Du.user.id}`);
  check('detail langganan pengguna (status, riwayat, Duo)', admUser.status === 200 && admUser.data?.subscription?.plan === 'DUO' && admUser.data.orders?.length === 1 && admUser.data.membership?.member_type === 'DUO', admUser.data?.subscription);
  const fanAdm = await call(TA, 'GET', '/v1/admin/premium/subscriptions');
  check('daftar langganan tertutup untuk pengguna biasa (403)', fanAdm.status === 403, fanAdm.status);
  const rep = await call(SA, 'GET', '/v1/admin/reports/premium');
  check('laporan Premium Super Admin: MRR, pelanggan per paket, masa coba, konversi', rep.status === 200 && rep.data?.kpis?.length >= 8 && rep.data.kpis[0].value > 0 && Array.isArray(rep.data.series?.points), [rep.status, rep.data?.kpis?.slice(0, 3)]);
  const repOps = await call(OPSP, 'GET', '/v1/admin/reports/premium');
  check('laporan Premium khusus Super Admin (OPS 403)', repOps.status === 403, repOps.status);
  const wib = new Date(Date.now() + 7 * 3600_000).toISOString().slice(0, 7);
  const revP = await call(OPSP, 'GET', `/v1/admin/premium/revenue?period=${wib}`);
  check('pendapatan Premium periode berjalan (kas DPP dari ledger)', revP.status === 200 && revP.data?.cash_dpp >= ind.quotes.MONTHLY.dpp + stu.quotes.MONTHLY.dpp + duo.quotes.YEARLY.dpp, revP.data);

  // Pemberian manual Super Admin mengambil alih langganan berbayar (tidak ada tagihan/perpanjangan ganda).
  const grantUntil = new Date(Date.now() + 90 * 86_400_000).toISOString();
  const grant = await call(SA, 'PATCH', `/v1/admin/iam/users/${A.user.id}`, { member_type: 'INDIVIDUAL', member_until: grantUntil, reason: 'kompensasi uji e2e' });
  const stGrant = await until(() => call(TA, 'GET', '/v1/premium/me'), (r) => r.data?.subscription?.status === 'CANCELLED', 15000, 1000);
  check('pemberian manual Super Admin tetap jalan & menghentikan perpanjangan berbayar', grant.status === 200 && grant.data?.member_source === 'ADMIN' && stGrant.data?.subscription?.auto_renew === false && stGrant.data.membership?.member_until === grantUntil, [grant.status, stGrant.data?.subscription]);

  // Pemeliharaan: checkout ditolak di gateway, paket tetap terbaca.
  await setP({ 'maintenance.enabled': true }, 'uji pemeliharaan Premium');
  const mCo = await until(() => call(TC, 'POST', '/v1/premium/checkout', { plan: 'INDIVIDUAL', cycle: 'YEARLY' }, true), (r) => r.status === 503, 12000);
  const mPlans = await call(null, 'GET', '/v1/premium/plans');
  await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['maintenance.enabled'], reason: 'selesai uji pemeliharaan Premium' });
  await waitGatewayWritable();
  check('pemeliharaan: checkout Premium 503, paket tetap terbaca', mCo.status === 503 && mPlans.status === 200, [mCo.status, mPlans.status]);
  const reconEnd = await call(SA, 'GET', '/v1/admin/finance/reconciliation');
  check('ledger seimbang setelah seluruh skenario Premium', reconEnd.data?.balanced === true, reconEnd.data && { d: reconEnd.data.total_debit, c: reconEnd.data.total_credit });
  await call(SA, 'POST', '/v1/admin/platform/settings/reset', { keys: ['subscription.enabled'], reason: 'selesai uji e2e Premium' });
}

{
  // Ubah nama artis: anggota langsung org artis ber-KYC; artis terverifikasi lewat tinjauan admin; slug tetap; nama org IAM ikut.
  console.log('\n▶ Ubah nama artis');
  const SENJA = SEED.artists[0];
  const ART = (await login(SEED.emails.artist)).access_token;
  const MGR = (await login(SEED.emails.manager)).access_token;
  const SA = (await login(SEED.emails.superadmin)).access_token;
  const st = await call(ART, 'GET', `/v1/studio/artists/${SENJA.id}/name`);
  check('status nama: pemilik Senja ber-KYC boleh, artis terverifikasi', st.status === 200 && st.data?.can_rename === true && st.data.verified === true, st.data);
  const mg = await call(MGR, 'PUT', `/v1/studio/artists/${SENJA.id}/name`, { name: 'Senja Diambil Manajer' });
  check('manajer (akses lewat manajemen) tidak bisa mengubah nama (403)', mg.status === 403, mg.status);
  const sub = await call(ART, 'PUT', `/v1/studio/artists/${SENJA.id}/name`, { name: 'Senja Kolektif Baru' });
  const pub0 = await call(null, 'GET', `/v1/catalog/artists/${SENJA.slug}`);
  check('artis terverifikasi: pengajuan PENDING, nama publik belum berubah', sub.data?.status === 'PENDING' && pub0.data?.name === SENJA.name, [sub.status, sub.data, pub0.data?.name]);
  const qn = await call(SA, 'GET', '/v1/admin/qc/artist-names');
  check('antrean admin memuat pengajuan nama', qn.status === 200 && qn.data?.data?.some((x: any) => x.artist_id === SENJA.id && x.pending_name === 'Senja Kolektif Baru'), qn.status);
  const ok = await call(SA, 'POST', `/v1/admin/qc/artist-names/${SENJA.id}/decision`, { approve: true });
  const pub1 = await call(null, 'GET', `/v1/catalog/artists/${SENJA.slug}`);
  check('disetujui: nama publik berubah, slug lama tetap jalan', ok.status === 200 && pub1.status === 200 && pub1.data?.name === 'Senja Kolektif Baru' && pub1.data.slug === SENJA.slug, [ok.status, pub1.data?.name]);
  const me = await until(() => call(ART, 'GET', '/v1/me'), (r) => r.data?.orgs?.some((o: any) => o.artist_id === SENJA.id && o.name === 'Senja Kolektif Baru'), 15000, 500);
  check('nama org artis di IAM ikut berubah (event)', me.data?.orgs?.some((o: any) => o.artist_id === SENJA.id && o.name === 'Senja Kolektif Baru'), me.data?.orgs?.map((o: any) => o.name));
  // Pulihkan nama seed agar run berikutnya konsisten.
  await call(ART, 'PUT', `/v1/studio/artists/${SENJA.id}/name`, { name: SENJA.name });
  const back = await call(SA, 'POST', `/v1/admin/qc/artist-names/${SENJA.id}/decision`, { approve: true });
  check('nama seed dipulihkan', back.status === 200 && back.data?.name === SENJA.name, back.data);
}

{
  // Form event promotor: poster unggahan lokal (purpose=event), maps_url Google Maps, jendela penjualan.
  console.log('\n▶ Event: poster unggahan, maps_url, jendela penjualan');
  const org = SEED.orgs.pensiPromotor;
  const png = pngSquare(600);
  const init = await call(P, 'POST', '/v1/studio/uploads', { kind: 'artwork', purpose: 'event', org_id: org, filename: 'poster.png', content_type: 'image/png', size: png.length });
  const put = await fetch(BASE + init.data?.upload_url, { method: 'PUT', headers: { authorization: `Bearer ${P}`, 'content-type': 'image/png' }, body: new Uint8Array(png) });
  const putJ: any = await put.json().catch(() => null);
  check('poster event: unggah 600x600 oleh promotor sukses', init.status === 201 && put.status === 200 && /^\/v1\/catalog\/media\//.test(putJ?.public_url ?? ''), [init.status, put.status, putJ]);
  const starts = new Date(Date.now() + 30 * 86_400_000);
  const base = { org_id: org, city: 'Bandung', venue_name: 'Aula E2E', starts_at: starts.toISOString(), ends_at: new Date(starts.getTime() + 3 * 3600_000).toISOString(), ticket_types: [{ name: 'Reguler', price: 72_500, quota: 10, max_per_account: 20 }] };
  const MAPS = 'https://maps.app.goo.gl/e2eVenue123';
  const okEv = await call(P, 'POST', '/v1/ticketing/events', { ...base, title: `E2E Poster ${Date.now()}`, poster_url: putJ?.public_url, maps_url: MAPS });
  check('event: poster unggahan + maps_url sah dibuat (201), poster tersimpan', okEv.status === 201 && /^\/v1\/catalog\/media\//.test(okEv.data?.poster_url ?? '') && okEv.data?.maps_url === MAPS, [okEv.status, okEv.data?.poster_url, okEv.data?.maps_url, okEv.data?.detail]);
  const posterName = (okEv.data?.poster_url ?? '').split('/').pop();
  const refs = await call(null, 'GET', '/v1/ticketing/internal/media/references');
  check('referensi internal tidak terbuka lewat gateway publik', refs.status !== 200, refs.status);
  await call(P, 'POST', `/v1/ticketing/events/${okEv.data?.id}/publish`);
  const pub = await call(null, 'GET', `/v1/ticketing/events/${okEv.data?.id}`);
  check('maps_url tampil di detail event publik', pub.status === 200 && pub.data?.maps_url === MAPS, [pub.status, pub.data?.maps_url]);
  if (posterName) {
    const media = await fetch(`${BASE}/v1/catalog/media/${posterName}`);
    check('poster event dapat diambil publik (200 image)', media.status === 200 && (media.headers.get('content-type') ?? '').startsWith('image/'), [media.status, media.headers.get('content-type')]);
  }
  const badMaps = await call(P, 'POST', '/v1/ticketing/events', { ...base, title: `E2E MapsBad ${Date.now()}`, maps_url: 'https://evil.example.com/maps/x' });
  check('maps_url non-Google ditolak (400)', badMaps.status === 400, [badMaps.status, badMaps.data?.detail]);
  const badMaps2 = await call(P, 'POST', '/v1/ticketing/events', { ...base, title: `E2E MapsBad2 ${Date.now()}`, maps_url: 'https://www.google.com/search?q=x' });
  check('maps_url google.com non-/maps ditolak (400)', badMaps2.status === 400, badMaps2.status);
  const lateSale = await call(P, 'POST', '/v1/ticketing/events', { ...base, title: `E2E SaleLate ${Date.now()}`, ticket_types: [{ name: 'Telat', price: 1000, quota: 5, sale_ends_at: new Date(starts.getTime() + 3600_000).toISOString() }] });
  check('sale_ends_at > starts_at ditolak (422 SALE_AFTER_EVENT_START)', lateSale.status === 422 && lateSale.data?.code === 'SALE_AFTER_EVENT_START', [lateSale.status, lateSale.data]);
  const fanPoster = await call(F, 'POST', '/v1/studio/uploads', { kind: 'artwork', purpose: 'event', org_id: org, filename: 'p.png', content_type: 'image/png', size: png.length });
  check('fan non-anggota org tidak bisa unggah poster event (403)', fanPoster.status === 403, fanPoster.status);
  const fakePoster = await call(P, 'POST', '/v1/ticketing/events', { ...base, title: `E2E PosterFake ${Date.now()}`, poster_url: '/v1/catalog/media/00000000-0000-0000-0000-000000000000.jpg' });
  check('poster platform yang tidak ada ditolak (422)', fakePoster.status === 422, [fakePoster.status, fakePoster.data?.code]);
  if (okEv.data?.id) await call(P, 'POST', `/v1/ticketing/events/${okEv.data.id}/cancel`, { reason: 'uji e2e' });
}

// ---------------- Dasbor Super Admin: insights (#120) ----------------
{
  console.log('\n▶ Dasbor Super Admin: ringkasan, demografi, analitik');
  const base = '/v1/admin/platform/insights';
  const sum = await call(S, 'GET', `${base}/summary?range=30d`);
  check(
    'insights/summary: 200, semua bagian terisi (partial kosong), KPI & definisi pendapatan ada',
    sum.status === 200 && Array.isArray(sum.data?.partial) && sum.data.partial.length === 0 && sum.data.kpis?.users_total > 0 && /neto ppn/i.test(JSON.stringify(sum.data.definitions?.kpis?.subscription_revenue_net ?? '')),
    [sum.status, sum.data?.partial, sum.data?.kpis],
  );
  const sum7 = await call(S, 'GET', `${base}/summary?range=7d`);
  check('insights/summary: rentang 7d berbeda, deret 7 hari', sum7.status === 200 && sum7.data?.playback?.streams?.series?.length === 7, [sum7.status, sum7.data?.playback?.streams?.series?.length]);
  const demo = await call(S, 'GET', `${base}/demographics`);
  check(
    'insights/demographics: 200, k=10, heat tanpa titik < k, tanpa email/id',
    demo.status === 200 && demo.data?.k === 10 && demo.data.iam?.heat?.every((h: any) => h.weight >= 10) && !/@|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-/.test(JSON.stringify(demo.data)),
    [demo.status, demo.data?.k, demo.data?.iam?.heat],
  );
  const ana = await call(S, 'GET', `${base}/analytics?range=30d`);
  check('insights/analytics: 200 & bentuk konten/checkout/ticketing', ana.status === 200 && Array.isArray(ana.data?.partial) && 'content' in ana.data && 'checkout' in ana.data, [ana.status, ana.data?.partial]);
  check('insights: rentang tidak valid ditolak (4xx)', (await call(S, 'GET', `${base}/summary?range=1y`)).status >= 400);
  const insArtist = F; // pengguna biasa (fan)
  for (const ep of ['summary', 'demographics', 'analytics']) {
    check(`insights/${ep}: pengguna biasa 403, tanpa token 401`, (await call(insArtist, 'GET', `${base}/${ep}`)).status === 403 && (await call(null, 'GET', `${base}/${ep}`)).status === 401);
  }
  const insInternal = await call(S, 'GET', '/internal/insights/summary');
  check('endpoint internal tidak diteruskan gateway (404)', insInternal.status === 404, insInternal.status);
}

console.log(`\n${failed ? '\x1b[31m' : '\x1b[32m'}${passed} lulus, ${failed} gagal\x1b[0m\n`);
process.exit(failed ? 1 : 0);
