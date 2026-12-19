import { createCipheriv, createDecipheriv, createHash, randomBytes, randomInt } from 'node:crypto';
import { adminPermissions } from '@rave/domain/settings';
import { config, publish, settings, signAccessToken, uuidv7, ACCESS_TOKEN_TTL_SEC, type Client, type OrgClaim, type PlatformRole } from '@rave/service-kit';

/** Pool atau client transaksi — keduanya punya .query() yang mengembalikan { rows }. */
export interface Q {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[]; rowCount: number | null }>;
}

export const POLICY_VERSION = 'v1-2026-10';
export const REFRESH_TTL_DAYS = 30;
export const OTP_TTL_SEC = 300;
export const OTP_MAX_ATTEMPTS = 5;

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
export const otpCode = () => String(randomInt(0, 1_000_000)).padStart(6, '0');
export const randomToken = () => randomBytes(32).toString('base64url');

export function normalizeDestination(channel: string, dest: string): string {
  if (channel === 'email' || dest.includes('@')) return dest.trim().toLowerCase();
  let d = dest.replace(/\D/g, '');
  if (d.startsWith('0')) d = '62' + d.slice(1);
  return '+' + d;
}

// ---- Enkripsi kolom AES-256-GCM (TDD §11.5) ----
const kycKey = () => createHash('sha256').update(process.env.KYC_KEY ?? `${config.jwtSecret}:kyc`).digest();
export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', kycKey(), iv);
  const ct = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]).toString('base64');
}
export function decrypt(enc: string): string {
  const b = Buffer.from(enc, 'base64');
  const d = createDecipheriv('aes-256-gcm', kycKey(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}
export const mask = (s: string) => (s.length <= 4 ? '****' : '*'.repeat(s.length - 4) + s.slice(-4));

// ---- Org & klaim ----
export interface OrgRow {
  id: string;
  type: OrgClaim['type'];
  name: string;
  role: OrgClaim['role'];
  artist_id: string | null;
  direct: boolean;
  pro_plan?: string | null;
  pro_status?: string | null;
  pro_until?: string | Date | null;
}

/**
 * Peran efektif anggota org MANAGEMENT di org ARTIST yang dikelola (M3, review keamanan P-7). Tidak pernah melebihi
 * peran di manajemen dan tidak pernah memberi hak yang tidak dimiliki sebelumnya:
 * - OWNER/ADMIN manajemen → ADMIN (bukan OWNER: aksi khusus pemilik artis, mis. penarikan dana, tetap milik artis).
 * - MEMBER → MEMBER (kerja studio/podcast/acara seperti anggota biasa).
 * - FINANCE → VIEWER: FINANCE di org artis membuka penarikan saldo wallet artis — tidak diturunkan lewat manajemen.
 * - VIEWER → VIEWER.
 */
export function managedRole(managementRole: string): OrgClaim['role'] {
  if (managementRole === 'OWNER' || managementRole === 'ADMIN') return 'ADMIN';
  if (managementRole === 'MEMBER') return 'MEMBER';
  return 'VIEWER';
}

/** Peringkat untuk memilih peran tertinggi di antara beberapa jalur manajemen (hanya ADMIN/MEMBER/VIEWER). */
const MANAGED_RANK: Record<string, number> = { VIEWER: 1, MEMBER: 2, ADMIN: 3 };

/**
 * Org langsung + org ARTIST yang dikelola org MANAGEMENT milik user (peran efektif: `managedRole`).
 * Beberapa org manajemen mengelola artis yang sama → peran tertinggi. Keanggotaan langsung di org artis tetap dipakai
 * (direct = true); hanya ditingkatkan bila peran langsungnya VIEWER/MEMBER dan jalur manajemen memberi peran yang
 * lebih tinggi (ADMIN ⊇ MEMBER ⊇ VIEWER). OWNER/FINANCE langsung tidak pernah ditimpa (FINANCE tidak sebanding).
 */
export async function loadOrgs(q: Q, userId: string): Promise<OrgRow[]> {
  const direct = await q.query(
    `SELECT o.id, o.type, o.name, m.role, o.artist_id, o.pro_plan, o.pro_status, o.pro_until, true AS direct FROM memberships m JOIN orgs o ON o.id = m.org_id WHERE m.user_id = $1 ORDER BY m.created_at`,
    [userId],
  );
  const managed = await q.query(
    `SELECT a.id, a.type, a.name, m.role AS management_role, a.artist_id, a.pro_plan, a.pro_status, a.pro_until
       FROM memberships m
       JOIN orgs mo ON mo.id = m.org_id AND mo.type = 'MANAGEMENT'
       JOIN management_artists ma ON ma.management_org_id = mo.id AND (ma.valid_to IS NULL OR ma.valid_to >= current_date)
       JOIN orgs a ON a.id = ma.artist_org_id
      WHERE m.user_id = $1`,
    [userId],
  );
  const best = new Map<string, OrgRow>();
  for (const { management_role, ...r } of managed.rows) {
    const role = managedRole(management_role);
    const cur = best.get(r.id);
    if (!cur || MANAGED_RANK[role] > MANAGED_RANK[cur.role]) best.set(r.id, { ...r, role, direct: false });
  }
  const out: OrgRow[] = direct.rows.map((d) => {
    const m = best.get(d.id);
    best.delete(d.id);
    const upgradable = d.role === 'VIEWER' || d.role === 'MEMBER';
    return m && upgradable && MANAGED_RANK[m.role] > MANAGED_RANK[d.role] ? { ...d, role: m.role } : d;
  });
  return [...out, ...best.values()];
}

const ROLE_BY_ORG: Record<string, PlatformRole> = {
  ARTIST: 'artist',
  MANAGEMENT: 'manager',
  LABEL: 'label',
  PROMOTOR: 'promotor',
  CREATOR: 'creator',
  VENUE: 'promotor',
};

export function deriveRoles(adminRole: string | null, orgs: OrgRow[]): PlatformRole[] {
  const roles = new Set<PlatformRole>(['fan']);
  for (const o of orgs) if (o.direct) roles.add(ROLE_BY_ORG[o.type]);
  if (adminRole) roles.add('admin');
  if (adminRole === 'SUPER_ADMIN') roles.add('superadmin');
  return [...roles];
}

export async function kycStatus(q: Q, userId: string): Promise<string> {
  const r = await q.query(`SELECT status FROM kyc_submissions WHERE user_id = $1 ORDER BY (status='VERIFIED') DESC, created_at DESC LIMIT 1`, [userId]);
  return r.rows[0]?.status ?? 'NONE';
}

export const MEMBER_TYPES = ['FREE', 'INDIVIDUAL', 'STUDENT', 'DUO'] as const;
export type MemberType = (typeof MEMBER_TYPES)[number];

/** Premium efektif: jenis member berbayar yang belum kedaluwarsa (fallback kolom lama `premium`). */
export function memberActive(u: { member_type?: string | null; member_until?: string | Date | null; premium?: boolean }): boolean {
  const type = u.member_type ?? (u.premium ? 'INDIVIDUAL' : 'FREE');
  if (type === 'FREE') return false;
  return !u.member_until || new Date(u.member_until).getTime() > Date.now();
}

// ---- Verifikasi akun (badge "Verified") — tidak memengaruhi tier/fitur ----
export const GENDERS = ['male', 'female', 'other', 'undisclosed'] as const;
export const VERIFY_MIN_AGE = 13;
export const BIO_MIN = 20;
export const VERIFY_KEYS = ['full_name', 'birth_date', 'id_number', 'gender', 'bio', 'socials', 'avatar', 'city', 'email', 'phone'] as const;
export type VerifyKey = (typeof VERIFY_KEYS)[number];
/** Kunci yang wajib untuk KYC. `phone` hanya wajib bila `kyc.require_phone` menyala (bawaan mati: penyedia WhatsApp belum ada). */
export const requiredVerifyKeys = (): VerifyKey[] => (settings.get('kyc.require_phone') === true ? [...VERIFY_KEYS] : VERIFY_KEYS.filter((k) => k !== 'phone'));
/** Kunci wajib yang belum terpenuhi pada `checklist`. */
export const missingVerifyKeys = (checklist: Record<VerifyKey, boolean>): VerifyKey[] => requiredVerifyKeys().filter((k) => !checklist[k]);
export type VerificationStatus = 'NONE' | 'PENDING' | 'VERIFIED' | 'REJECTED';

/** Umur (tahun penuh) dari tanggal lahir YYYY-MM-DD. */
export function ageOf(birth: string | Date, now = new Date()): number {
  const b = new Date(`${typeof birth === 'string' ? birth.slice(0, 10) : isoDate(birth)}T00:00:00Z`);
  let a = now.getUTCFullYear() - b.getUTCFullYear();
  if (now.getUTCMonth() < b.getUTCMonth() || (now.getUTCMonth() === b.getUTCMonth() && now.getUTCDate() < b.getUTCDate())) a--;
  return a;
}
/** Kolom `date` → 'YYYY-MM-DD'. node-pg mengurai `date` sebagai tengah malam WAKTU LOKAL → pakai komponen lokal
 *  (toISOString() akan menggeser sehari di zona UTC+). */
export const isoDate = (d: unknown): string | null => {
  if (d instanceof Date) return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return d ? String(d).slice(0, 10) : null;
};

/**
 * Daftar periksa data wajib verifikasi. Email & WhatsApp dianggap terverifikasi bila terhubung sebagai identitas login
 * (dibuktikan lewat OTP) — email juga sah bila akun masuk lewat Google/Apple/Facebook (email dari penyedia).
 */
export async function verificationChecklist(q: Q, u: any): Promise<Record<VerifyKey, boolean>> {
  const ids = (await q.query(`SELECT provider, subject FROM identities WHERE user_id = $1`, [u.id])).rows as { provider: string; subject: string }[];
  // NIK: tersimpan di profil, atau sudah tercatat lewat KYC lama yang disetujui.
  const hasNik = !!u.id_number_enc || (await identityVerified(q, u.id));
  const socials = Array.isArray(u.socials) ? (u.socials as string[]) : [];
  const birth = isoDate(u.birth_date);
  return {
    full_name: (u.full_name ?? '').trim().length >= 3,
    birth_date: !!birth && ageOf(birth) >= VERIFY_MIN_AGE,
    id_number: hasNik,
    gender: GENDERS.includes(u.gender),
    bio: (u.bio ?? '').trim().length >= BIO_MIN,
    socials: socials.some((x) => /^https?:\/\/\S+\.\S+/i.test(x)),
    avatar: !!u.avatar_url,
    city: !!(u.city ?? '').trim(),
    email: !!u.email && ids.some((i) => (i.provider === 'email' && i.subject === u.email) || ['google', 'apple', 'facebook'].includes(i.provider)),
    phone: !!u.phone && ids.some((i) => i.provider === 'whatsapp' && i.subject === u.phone),
  };
}

/** Identitas sudah terverifikasi (KYC disetujui — dari verifikasi akun, KYC lama, atau KYB) → syarat tarik dana & event. */
export async function identityVerified(q: Q, userId: string): Promise<boolean> {
  return (await q.query(`SELECT 1 FROM kyc_submissions WHERE user_id = $1 AND status = 'VERIFIED' LIMIT 1`, [userId])).rows.length > 0;
}

/**
 * Satu status verifikasi (verifikasi akun = KYC identitas): VERIFIED (disetujui; badge tampil bila `verified_at`, yaitu
 * data diri lengkap) › PENDING (menunggu review) › REJECTED (pengajuan terakhir ditolak) › NONE.
 * Pengguna dengan KYC lama yang disetujui otomatis VERIFIED — badge muncul setelah melengkapi data diri.
 */
export async function verificationStatus(q: Q, u: { id: string; verified_at?: unknown }): Promise<VerificationStatus> {
  if (u.verified_at || (await identityVerified(q, u.id))) return 'VERIFIED';
  const r = (await q.query(`SELECT status FROM verification_requests WHERE user_id = $1 ORDER BY created_at DESC LIMIT 1`, [u.id])).rows[0];
  return r?.status === 'PENDING' ? 'PENDING' : r?.status === 'REJECTED' ? 'REJECTED' : 'NONE';
}

/**
 * Hapus akun (UU PDP): lepas semua identitas login, cabut sesi, anonimkan data pribadi (termasuk data verifikasi),
 * hapus persetujuan, batalkan pengajuan verifikasi yang menunggu. Baris `users` tetap ada (deleted_at) agar riwayat
 * transaksi/royalti tetap konsisten. Dipakai hapus mandiri (/v1/me) & hapus oleh Super Admin.
 */
export async function anonymizeUser(q: Q, id: string) {
  await q.query(`DELETE FROM identities WHERE user_id = $1`, [id]);
  await q.query(`UPDATE refresh_tokens SET revoked_at = coalesce(revoked_at, now()) WHERE user_id = $1`, [id]);
  await q.query(
    `UPDATE users SET email = NULL, phone = NULL, display_name = 'Akun dihapus', avatar_url = NULL, city = NULL, genres = '{}',
       full_name = NULL, birth_date = NULL, gender = NULL, bio = NULL, socials = '[]'::jsonb, verified_at = NULL, verified_by = NULL,
       id_number_enc = NULL, id_number_masked = NULL,
       totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL, totp_last_step = 0,
       totp_failures = 0, totp_locked_until = NULL, mfa_enabled = false,
       deleted_at = now(), updated_at = now()
     WHERE id = $1`,
    [id],
  );
  await q.query(`DELETE FROM consents WHERE user_id = $1`, [id]);
  await q.query(`DELETE FROM mfa_recovery_codes WHERE user_id = $1`, [id]);
  await q.query(`DELETE FROM mfa_challenges WHERE user_id = $1`, [id]);
  await q.query(`UPDATE verification_requests SET status = 'CANCELLED', decided_at = now() WHERE user_id = $1 AND status = 'PENDING'`, [id]);
  // Perangkat unduhan offline (P-7): cabut & hapus data pengenal perangkat (nama, versi aplikasi, kunci publik & sidik
  // jarinya). Baris tetap ada agar laporan putar offline sebelum penghapusan tetap bisa divalidasi (waktu cabut).
  await q.query(
    `UPDATE user_devices SET revoked_at = coalesce(revoked_at, now()), revoked_by = coalesce(revoked_by, $1),
            name = 'Perangkat dihapus', app_version = NULL, public_key = '', key_fingerprint = ''
      WHERE user_id = $1`,
    [id],
  );
  // Playback mencabut semua lisensi offline akun ini (konsumen idempoten).
  await publish(q as unknown as Client, 'iam.user.deleted', id, { userId: id });
}

export async function buildMe(q: Q, userId: string) {
  const u = (await q.query(`SELECT * FROM users WHERE id = $1 AND deleted_at IS NULL`, [userId])).rows[0];
  if (!u) return null;
  const orgs = await loadOrgs(q, userId);
  const termsAccepted = await acceptedTermsVersion(q, userId);
  return {
    id: u.id,
    email: u.email,
    phone: u.phone,
    display_name: u.display_name,
    avatar_url: u.avatar_url,
    city: u.city,
    /** Data profil lengkap (verifikasi akun). */
    full_name: (u.full_name as string | null) ?? null,
    birth_date: isoDate(u.birth_date),
    gender: (u.gender as (typeof GENDERS)[number] | null) ?? null,
    bio: (u.bio as string | null) ?? null,
    socials: (Array.isArray(u.socials) ? u.socials : []) as string[],
    /** NIK tersamar (nilai asli terenkripsi, tidak pernah dikirim ke klien). */
    id_number_masked: (u.id_number_masked as string | null) ?? (await q.query(`SELECT id_number_masked FROM kyc_submissions WHERE user_id = $1 AND status = 'VERIFIED' ORDER BY created_at DESC LIMIT 1`, [u.id])).rows[0]?.id_number_masked ?? null,
    /** Badge "Verified" — penanda identitas saja, tidak mengubah tier/fitur. */
    verified: !!u.verified_at,
    verified_at: (u.verified_at as string | null) ?? null,
    verification_status: await verificationStatus(q, u),
    /** Bahasa antarmuka pilihan ('id' | 'en'); null = ikuti perangkat / default platform. */
    locale: (u.locale as 'id' | 'en' | null) ?? null,
    /** Tema aplikasi dengar pilihan pengguna ('light' | 'dark' | 'system'); null = default platform (appearance.player_theme). */
    theme: (u.theme as 'light' | 'dark' | 'system' | null) ?? null,
    genres: u.genres,
    roles: deriveRoles(u.admin_role ?? (u.is_admin ? 'OPS' : null), orgs),
    orgs: orgs.map((o) => ({ id: o.id, type: o.type, name: o.name, role: o.role, artist_id: o.artist_id, direct: o.direct, pro: orgPro(o) })),
    kyc_status: await kycStatus(q, userId),
    mfa_enabled: u.mfa_enabled,
    /** Aplikasi authenticator (TOTP) aktif — bisa masuk dengan email + kode authenticator. */
    totp_enabled: !!u.totp_enabled_at,
    onboarded: u.onboarded,
    premium: memberActive(u),
    /** Jenis member (diatur Super Admin): FREE | INDIVIDUAL | STUDENT | DUO; `member_until` null = tanpa batas. */
    member_type: (u.member_type as MemberType | undefined) ?? (u.premium ? 'INDIVIDUAL' : 'FREE'),
    member_until: (u.member_until as string | null) ?? null,
    /** Sumber masa member: ADMIN (pemberian tim RAVE) | SUBSCRIPTION (langganan berbayar) | TRIAL (masa coba) | DUO (anggota Duo); null = data lama. */
    member_source: (u.member_source as string | null) ?? null,
    admin_role: (u.admin_role as string | null) ?? null,
    /** Izin back office efektif (matriks "Peran & Akses", dibaca terkini) — untuk menu & halaman di web. */
    admin_permissions: adminPermissions(u.admin_role ?? (u.is_admin ? 'OPS' : null), (k) => settings.get(k)),
    suspended_at: u.suspended_at as string | null,
    created_at: u.created_at,
    /** Versi S&K aktif & yang terakhir disetujui pengguna; `terms_reaccept_required` true bila versi aktif belum disetujui. Klien lama boleh mengabaikan (tidak diblokir). */
    terms_version: activeTermsVersion() || null,
    terms_accepted_version: termsAccepted,
    terms_reaccept_required: !!activeTermsVersion() && termsAccepted !== activeTermsVersion(),
  };
}
/** Versi S&K aktif (pengaturan `legal.terms_version`); kosong = belum diwajibkan. */
export const activeTermsVersion = (): string => String(settings.get('legal.terms_version') ?? '').trim();

/** Versi S&K terakhir yang disetujui pengguna (peristiwa `terms` terbaru yang granted), null bila belum pernah. */
export async function acceptedTermsVersion(q: Q, userId: string): Promise<string | null> {
  const r = (await q.query(`SELECT policy_version FROM consent_events WHERE user_id = $1 AND purpose = 'terms' AND granted ORDER BY id DESC LIMIT 1`, [userId])).rows[0];
  return (r?.policy_version as string | undefined) ?? null;
}

/**
 * Catat persetujuan S&K versi `version` (append-only; tidak mencatat ganda bila versi terakhir yang disetujui sama).
 * Mengembalikan true bila peristiwa baru tercatat.
 */
export async function recordTermsAcceptance(tx: Client, userId: string, version: string, channel = 'app', evidence: { ip?: string | null; userAgent?: string | null } = {}): Promise<boolean> {
  await tx.query(`SELECT 1 FROM users WHERE id = $1 FOR UPDATE`, [userId]); // serialkan klik ganda/paralel per pengguna
  if ((await acceptedTermsVersion(tx, userId)) === version) return false;
  // Bukti: IP (alamat pertama X-Forwarded-For) & user-agent dipangkas; hanya diisi saat pengguna mencentang (pendaftaran).
  const ip = evidence.ip ? String(evidence.ip).split(',')[0]!.trim().slice(0, 64) || null : null;
  const ua = evidence.userAgent ? String(evidence.userAgent).slice(0, 300) : null;
  await tx.query(`INSERT INTO consent_events (user_id, purpose, policy_version, granted, channel, ip, user_agent) VALUES ($1,'terms',$2,true,$3,$4,$5)`, [userId, version, channel, ip, ua]);
  return true;
}

/** Akun yang belum pernah login dan belum punya persetujuan S&K apa pun (mis. akun bayangan undangan org). */
export async function isFirstLogin(tx: Client, userId: string): Promise<boolean> {
  const r = (
    await tx.query(
      `SELECT u.last_login_at IS NULL AND NOT EXISTS (SELECT 1 FROM consent_events c WHERE c.user_id = u.id AND c.purpose = 'terms' AND c.granted) AS first FROM users u WHERE u.id = $1`,
      [userId],
    )
  ).rows[0];
  return !!r?.first;
}

export type Me = NonNullable<Awaited<ReturnType<typeof buildMe>>>;

/**
 * Catat sesi login baru. Onboarding hanya wajib pada login pertama: bila akun sudah pernah login sebelumnya
 * (`last_login_at` terisi), `onboarded` ditandai true walau onboarding dulu tidak diselesaikan.
 */
async function recordLogin(q: Q, me: Me): Promise<Me> {
  const r = (
    await q.query(`UPDATE users SET onboarded = onboarded OR last_login_at IS NOT NULL, last_login_at = now() WHERE id = $1 RETURNING onboarded`, [me.id])
  ).rows[0];
  return r ? { ...me, onboarded: r.onboarded } : me;
}

/**
 * Terbitkan access token (JWT 15 mnt) + refresh token berotasi dalam family yang sama.
 * Tanpa `familyId` = sesi baru (login) → dicatat sebagai login; dengan `familyId` = rotasi refresh.
 */
export async function issueTokens(q: Q, me: Me, familyId?: string) {
  if (!familyId) {
    me = await recordLogin(q, me);
    familyId = uuidv7();
  }
  const access = await signAccessToken({
    sub: me.id,
    email: me.email ?? undefined,
    name: me.display_name,
    roles: me.roles,
    orgs: me.orgs.map((o) => ({ id: o.id, type: o.type, role: o.role, artistId: o.artist_id, artist_id: o.artist_id, direct: o.direct }) as any),
    city: me.city,
    kyc: me.kyc_status === 'VERIFIED',
    premium: me.premium,
    admin_role: me.admin_role,
  });
  const refresh = randomToken();
  await q.query(
    `INSERT INTO refresh_tokens (id, user_id, family_id, token_hash, expires_at) VALUES ($1,$2,$3,$4, now() + make_interval(days => $5))`,
    [uuidv7(), me.id, familyId, sha256(refresh), REFRESH_TTL_DAYS],
  );
  return { access_token: access, refresh_token: refresh, token_type: 'Bearer' as const, expires_in: ACCESS_TOKEN_TTL_SEC, user: me };
}

export function orgOut(o: any) {
  return { id: o.id, type: o.type, name: o.name, slug: o.slug, city: o.city, verified: o.verified, artist_id: o.artist_id, created_at: o.created_at, pro: orgPro(o) };
}

/** Hak RAVE Pro org (null bila tidak berlangganan / sudah berakhir). PAST_DUE = masa tenggang, hak masih berlaku. */
export function orgPro(o: { pro_plan?: string | null; pro_status?: string | null; pro_until?: string | Date | null }) {
  if (!o.pro_plan || (o.pro_until && new Date(o.pro_until).getTime() <= Date.now())) return null;
  return { plan: o.pro_plan, status: o.pro_status ?? 'ACTIVE', until: o.pro_until ? new Date(o.pro_until).toISOString() : null };
}
