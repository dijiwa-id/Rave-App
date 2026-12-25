// Tipe respons API — cermin dari docs/API.md. Ubah dokumen kontrak dulu bila menambah field.
import type { AdBreakOutcome, AdCategory, AdCategoryTier, AdPlacement, AdType } from '@rave/domain/ads';
import type { AdminPermission } from '@rave/domain/settings';

export type OrgType = 'ARTIST' | 'MANAGEMENT' | 'LABEL' | 'PROMOTOR' | 'VENUE' | 'CREATOR';
export interface OrgClaim {
  id: string;
  type: OrgType;
  name: string;
  role: 'OWNER' | 'ADMIN' | 'FINANCE' | 'MEMBER' | 'VIEWER';
  artist_id: string | null;
  /** Hak RAVE Pro org (null = tidak berlangganan). PAST_DUE = masa tenggang, hak masih berlaku. */
  pro?: { plan: ProPlan; status: 'ACTIVE' | 'PAST_DUE'; until: string | null } | null;
}
export interface Me {
  id: string;
  email: string;
  phone: string | null;
  display_name: string;
  avatar_url: string | null;
  city: string | null;
  /** Data profil lengkap (verifikasi akun). */
  full_name?: string | null;
  birth_date?: string | null;
  gender?: 'male' | 'female' | 'other' | 'undisclosed' | null;
  bio?: string | null;
  socials?: string[];
  /** NIK tersamar (nilai asli terenkripsi di server). */
  id_number_masked?: string | null;
  /** Badge "Verified" — penanda identitas saja, tidak mengubah tier/fitur. */
  verified?: boolean;
  verified_at?: string | null;
  verification_status?: VerificationStatus;
  /** Bahasa antarmuka pilihan; null = ikuti perangkat / default platform. */
  locale?: 'id' | 'en' | null;
  /** Tema aplikasi dengar pilihan pengguna; null = default platform (appearance.player_theme). */
  theme?: 'light' | 'dark' | 'system' | null;
  genres: string[];
  roles: string[];
  orgs: OrgClaim[];
  kyc_status: 'NONE' | 'PENDING' | 'VERIFIED' | 'REJECTED';
  mfa_enabled: boolean;
  /** Verifikasi 2 langkah (aplikasi authenticator) aktif. */
  totp_enabled?: boolean;
  onboarded: boolean;
  premium: boolean;
  /** Jenis member (diatur Super Admin): FREE | INDIVIDUAL | STUDENT | DUO; `member_until` null = tanpa batas. */
  member_type?: MemberType;
  member_until?: string | null;
  /** Peran internal back office (ADMIN_ROLES di @rave/domain/settings); null = bukan admin. */
  admin_role?: string | null;
  /** Izin back office efektif ("Peran & Akses"); Super Admin = semua. */
  admin_permissions?: AdminPermission[];
  created_at: string;
  /** S&K berversi: versi aktif (null = belum diwajibkan), versi yang terakhir disetujui, dan flag perlu setuju ulang. */
  terms_version?: string | null;
  terms_accepted_version?: string | null;
  terms_reaccept_required?: boolean;
}
export type MemberType = 'FREE' | 'INDIVIDUAL' | 'STUDENT' | 'DUO';
export type VerificationStatus = 'NONE' | 'PENDING' | 'VERIFIED' | 'REJECTED';
export interface VerificationState {
  status: VerificationStatus;
  verified_at: string | null;
  checklist: Record<'full_name' | 'birth_date' | 'id_number' | 'gender' | 'bio' | 'socials' | 'avatar' | 'city' | 'email' | 'phone', boolean>;
  complete: boolean;
  /** Kunci checklist yang wajib (phone hanya bila `kyc.require_phone` menyala). Opsional agar API lama tetap kompatibel. */
  required?: string[];
  request: { id: string; status: string; reason: string | null; created_at: string; decided_at: string | null } | null;
}
export interface TokenResponse {
  access_token: string;
  refresh_token: string;
  token_type: 'Bearer';
  expires_in: number;
  user: Me;
}

/** Faktor pertama berhasil, akun ber-2FA: selesaikan dengan POST /v1/auth/token {grant_type:'mfa'}. */
export interface MfaChallenge {
  mfa_required: true;
  mfa_token: string;
  methods: ('totp' | 'recovery')[];
  expires_in: number;
}
export type LoginResponse = TokenResponse | MfaChallenge;
export const isMfaChallenge = (r: LoginResponse): r is MfaChallenge => 'mfa_required' in r && r.mfa_required === true;

export interface Paged<T> {
  data: T[];
  next_cursor?: string | null;
}

// ---- Catalog ----
export interface MediaItem {
  id: string;
  kind: 'release' | 'artist' | 'playlist' | 'show' | 'episode';
  title: string;
  subtitle: string;
  image_url: string;
  href: string;
}
export interface Category {
  id: string;
  name: string;
  color: string;
  image_url: string;
  href: string;
}
export interface ArtistRef {
  id: string;
  name: string;
  slug: string;
}
export interface ArtistSummary extends ArtistRef {
  image_url: string | null;
  city: string | null;
  genres: string[];
  verified: boolean;
  monthly_listeners: number;
}
/** Info audio master lagu (tanpa URL): format, lossless/hi-res, status pengolahan. null = media lama/eksternal. */
export interface TrackAudio {
  lossless: boolean;
  hires: boolean;
  sample_rate: number | null;
  bit_depth: number | null;
  codec: string | null;
  transcode_status: 'none' | 'pending' | 'processing' | 'done' | 'failed' | 'skipped';
}
export interface Track {
  id: string;
  title: string;
  duration_ms: number;
  explicit: boolean;
  isrc: string | null;
  track_number: number;
  play_count: number;
  has_lyrics: boolean;
  artist: ArtistRef;
  release: { id: string; title: string; cover_url: string | null };
  audio?: TrackAudio | null;
}
export interface ReleaseSummary {
  id: string;
  title: string;
  type: 'SINGLE' | 'EP' | 'ALBUM';
  cover_url: string | null;
  release_date: string;
  artist: ArtistRef;
}
export interface Release extends ReleaseSummary {
  status: 'DRAFT' | 'IN_REVIEW' | 'SCHEDULED' | 'LIVE' | 'REJECTED' | 'TAKEN_DOWN';
  label: string | null;
  genre: string | null;
  upc: string | null;
  explicit: boolean;
  tracks: Track[];
  qc_reason: string | null;
  /** Studio: sampul baru yang menunggu tinjauan QC (rilis LIVE/SCHEDULED). */
  pending_cover?: { url: string; submitted_at: string } | null;
  /** Studio: alasan penolakan pengajuan sampul terakhir. */
  cover_review_note?: string | null;
  /** Studio: perubahan metadata yang menunggu tinjauan QC (rilis LIVE/SCHEDULED). */
  pending_changes?: {
    release: Partial<Record<'title' | 'genre' | 'label' | 'explicit' | 'release_date', string | boolean | null>>;
    tracks: Record<string, Partial<Record<'title' | 'explicit', string | boolean>>>;
    note: string | null;
    submitted_at: string;
  } | null;
  /** Studio: alasan penolakan pengajuan perubahan terakhir. */
  changes_review_note?: string | null;
}
export type ArtistLinkPlatform = 'instagram' | 'tiktok' | 'youtube' | 'spotify' | 'apple_music' | 'soundcloud' | 'bandcamp' | 'x' | 'facebook' | 'website';
export interface ArtistLink {
  platform: ArtistLinkPlatform;
  url: string;
}
export interface Artist extends ArtistSummary {
  bio: string | null;
  cover_url: string | null;
  /** Tautan sosial/streaming (https) — kosong untuk artis lama. */
  links?: ArtistLink[];
  followers: number;
  top_tracks: Track[];
  releases: ReleaseSummary[];
  org_id: string | null;
}
export interface Show {
  id: string;
  kind: 'PODCAST' | 'FICTION';
  title: string;
  publisher: string;
  description: string;
  cover_url: string;
  category: string;
  age_rating?: string | null;
  content_warning?: string | null;
  explicit?: boolean;
}
export interface EpisodeEmbed {
  provider: string;
  src: string;
  kind: 'audio' | 'video';
  height: number;
}
export interface Episode {
  id: string;
  show_id: string;
  title: string;
  description: string;
  duration_ms: number;
  published_at: string;
  is_premium: boolean;
  season?: number | null;
  episode_number?: number | null;
  cover_url: string;
  /** upload = diputar pemutar RAVE; embed = iframe platform lain (lihat `embed`). */
  source?: 'upload' | 'embed';
  embed?: EpisodeEmbed | null;
}
export interface Split {
  id: string;
  type: 'MASTER' | 'PUBLISHING';
  party_name: string;
  email: string | null;
  pct: number;
  approved_at: string | null;
}

// ---- Library ----
export interface PlaylistSummary {
  id: string;
  title: string;
  description: string | null;
  cover_url: string | null;
  owner: { id: string; name: string };
  visibility: 'PUBLIC' | 'PRIVATE' | 'COLLAB';
  track_count: number;
  is_editorial: boolean;
  /** true = sampul diunggah pemilik; false = otomatis dari lagu pertama. */
  has_custom_cover?: boolean;
}
export interface Playlist extends PlaylistSummary {
  items: { item_id: string; added_at: string; track: Track }[];
}

// ---- Playback ----
export interface PlaybackSession {
  session_id: string;
  stream_url: string;
  expires_at: string;
  quality: string;
  codec_label: string;
  requested_quality?: string;
  /** Kualitas diturunkan: premium (HQ/Lossless khusus Premium) | preview | disabled | unavailable. */
  quality_capped?: 'premium' | 'preview' | 'disabled' | 'unavailable' | null;
  loudness_gain_db: number;
  /** Versi Lossless sedang dibuat on-demand (kebijakan transcoding.lossless_mode) — sesi ini memakai AAC 320. */
  lossless_pending?: boolean;
  preview_only: boolean;
  preview_ms: number | null;
  duration_ms: number;
}
export interface ArtistAnalytics {
  artist_id: string;
  days: number;
  streams: number;
  listeners: number;
  followers_gained: number;
  save_rate: number;
  skip_rate: number;
  daily: { date: string; streams: number; listeners: number }[];
  top_cities: { city: string; listeners: number }[];
  top_tracks: { track_id: string; title: string; streams: number }[];
  sources: { source: string; pct: number }[];
  age_groups: { group: string; pct: number }[];
}

// ---- Booking ----
export type BookingStatus =
  | 'DRAFT'
  | 'INQUIRY'
  | 'NEGOTIATING'
  | 'AGREED'
  | 'CONTRACT_SENT'
  | 'SIGNED'
  | 'BOOKED'
  | 'BOOKED_AND_SECURED'
  | 'AT_RISK'
  | 'SHOW_DAY'
  | 'COMPLETED'
  | 'SETTLED'
  | 'DECLINED'
  | 'EXPIRED'
  | 'CANCELLED_BY_PROMOTOR'
  | 'CANCELLED_BY_ARTIST'
  | 'FORCE_MAJEURE'
  | 'DISPUTED'
  /** Ditarik promotor sebelum kontrak (status baru backend). */
  | 'WITHDRAWN';
export interface RateItem {
  category: string;
  format: string;
  zone: string;
  duration_min: number;
  fee: number;
  rider_estimate: number;
  accommodation_by_promotor: boolean;
  transport_by_promotor: boolean;
}
export interface RateCard {
  artist_id: string;
  visibility: 'PUBLIC' | 'VERIFIED_PROMOTOR' | 'BY_REQUEST';
  valid_from: string | null;
  valid_to: string | null;
  from_fee: number | null;
  items: RateItem[];
}
export interface EpkContent {
  bio_short: string;
  bio_long: string;
  press_photos: string[];
  videos: string[];
  press_quotes: { quote: string; source: string }[];
  achievements: string[];
  rider: Record<string, unknown>;
  members: { name: string; role: string }[];
  public_metrics: string[];
}
export interface Epk extends EpkContent {
  artist: ArtistSummary;
  stats: {
    monthly_listeners: number;
    growth_90d_pct: number;
    top_cities: { city: string; listeners: number }[];
    age_groups: { group: string; pct: number }[];
    shows_12m: number;
    avg_rating: number | null;
    on_time_rate: number | null;
  };
  rate_card: { from_fee: number | null; visibility: string };
  contact: { name: string; email: string; phone: string };
  updated_at: string;
}
export interface CalendarSlot {
  id: string;
  artist_id: string;
  start_date: string;
  end_date: string;
  status: string;
  booking_id: string | null;
  note: string | null;
}
export interface DiscoveryResult {
  artist: ArtistSummary;
  from_fee: number | null;
  audience_match: number;
  listeners_in_city: number | null;
  avg_rating: number | null;
  shows_12m: number;
  available: boolean | null;
}
export interface BookingSummary {
  id: string;
  status: BookingStatus;
  status_label: string;
  artist: { id: string; name: string; image_url: string | null };
  promotor_org: { id: string; name: string };
  event_name: string;
  event_date: string;
  city: string;
  venue: string;
  category: string;
  format: string;
  latest_fee: number | null;
  budget: number;
  updated_at: string;
}
export interface Contract {
  id: string;
  booking_id: string;
  template_version: string;
  body_markdown: string;
  sha256: string;
  /** SENT/SIGNED/VOID = kontrak lama; selainnya status kontrak baru (OTP). */
  status: string;
  version?: number;
  contract_no?: string | null;
  require_artist_ack?: boolean;
  pdf_ready?: boolean;
  created_at: string;
  signed_at: string | null;
}
export interface Dispute {
  id: string;
  booking_id: string;
  by_party: string;
  reason: string;
  status: 'OPEN' | 'RESOLVED';
  outcome: string | null;
  note: string | null;
  created_at: string;
  kind?: 'GENERAL' | 'FORCE_MAJEURE';
  escalated_at?: string | null;
  age_days?: number;
  evidence?: string | null;
  claimed_costs?: number | null;
  awarded_costs?: number | null;
}
export interface Booking extends BookingSummary {
  start_time: string;
  duration_min: number;
  capacity: number;
  notes: string | null;
  hold_expires_at: string | null;
  offers: { id: string; by_party: 'promotor' | 'management'; fee: number; dp_pct: number; settlement_days_before: number; rider_notes: string | null; message: string | null; created_at: string }[];
  messages: { id: string; by_party: string; author_name: string; body: string; created_at: string }[];
  timeline: { from_status: string | null; to_status: string; actor: string; note: string | null; created_at: string }[];
  contract: Contract | null;
  invoice: { service_fee: number; dp: number; settlement: number; total_promotor: number; artist_commission: number } | null;
  /** Take rate booking ini — hanya bagian yang dikenakan ke pihak pembaca; `locked` = dikunci kontrak. */
  take_rate?: { promotor_service_fee_pct?: number; promotor_pro?: boolean; artist_commission_pct?: number; artist_pro?: boolean; locked: boolean };
  contact: { name: string; email: string; phone: string };
  my_party: 'promotor' | 'management' | 'admin';
  signatures: { party: string; signer_name: string; signed_at: string }[];
  show_done: { promotor: boolean; management: boolean };
  rating: { mine_submitted: boolean; revealed: boolean; received?: { scores: Record<string, number>; comment: string | null } };
  dispute: Dispute | null;
}

// ---- Finance ----
export interface Invoice {
  id: string;
  purpose: 'BOOKING_DP' | 'BOOKING_SETTLEMENT' | 'TICKET_ORDER';
  reference_id: string;
  amount: number;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'FAILED';
  due_at: string;
  paid_at: string | null;
  payer_user_id: string;
  payer_org_id: string | null;
  description: string;
  va_number: string | null;
  qris_payload: string | null;
  /** Penyedia tempat invoice dibayar / akan dibayar ('sandbox' | 'midtrans'). */
  provider?: string;
  checkout_url?: string | null;
}
export interface EscrowStatus {
  reference_id: string;
  status: string;
  held_amount: number;
  released_amount: number;
  refunded_amount: number;
  invoices: Invoice[];
}
export interface Wallet {
  party_id: string;
  balances: { royalty: number; offair: number; ticket: number; merch: number; tip: number; total: number };
  transactions: { id: string; source: string; amount: number; description: string; created_at: string }[];
  payouts: Payout[];
  /** Rekening tujuan terakhir + status pencocokan nama pemilik dengan nama KYC (#10). */
  bank_account?: { bank: string; number_masked: string; holder: string; review_status: BankReviewStatus; review_reason: string | null; reviewed_at: string | null } | null;
}
export type BankReviewStatus = 'matched' | 'needs_review' | 'approved' | 'rejected' | 'legacy';
export type PayoutStatus = 'PENDING_APPROVAL' | 'REQUESTED' | 'PROCESSING' | 'COMPLETED' | 'FAILED' | 'REJECTED';
/** Penarikan dana. PENDING_APPROVAL = menunggu dual control; REQUESTED + hold_until = tertahan masa tunggu rekening baru. */
export interface Payout {
  id: string;
  party_id: string;
  amount: number;
  status: PayoutStatus;
  approval_required: boolean;
  hold_until: string | null;
  decision_note: string | null;
  created_at: string;
  decided_at: string | null;
  completed_at: string | null;
  bank_review?: BankReviewStatus | null;
}
/** Baris antrean persetujuan payout di back office. */
export interface AdminPayoutRow {
  id: string;
  party_id: string;
  amount: number;
  status: PayoutStatus;
  bank: { bank: string; number: string; holder: string };
  requested_by: string;
  approval_required: boolean;
  hold_until: string | null;
  bank_changed_at: string | null;
  bank_review?: BankReviewStatus | null;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  transfer_ref?: string | null;
  account_stored?: boolean;
  created_at: string;
  completed_at: string | null;
}

/** Baris antrean tinjauan rekening (#10): nama pemilik rekening vs nama KYC. */
export interface AdminBankAccountRow {
  party_id: string;
  bank: string;
  number: string;
  holder: string;
  /** Versi rekening yang dilihat admin; dikirim balik saat memutus (409 bila rekening berubah). */
  version: string;
  review_status: BankReviewStatus;
  review_reason: 'name_mismatch' | 'organization' | 'kyc_name_unavailable' | null;
  kyc_name: string | null;
  open_payouts: number;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  updated_at: string;
}

// ---- Ticketing ----
export interface EventSummary {
  id: string;
  slug: string;
  title: string;
  poster_url: string | null;
  city: string;
  venue_name: string;
  starts_at: string;
  min_price: number | null;
  status: string;
  artists: { id: string; name: string }[];
}
export type WaitingRoomMode = 'auto' | 'on' | 'off';
/** Status antrean tiket (POST/GET /v1/ticketing/events/:id/queue). */
export interface QueueState {
  status: 'waiting' | 'admitted' | 'expired' | 'sold_out' | 'inactive' | 'not_joined';
  position: number | null;
  retry_after_s: number;
  admitted_until: string | null;
}
export interface EventDetail extends EventSummary {
  description: string;
  venue_address: string;
  /** Tautan Google Maps venue (opsional, diisi promotor). */
  maps_url?: string | null;
  ends_at: string;
  rules: string | null;
  org_id: string;
  booking_id: string | null;
  /** Waiting room sedang aktif untuk event ini (mode/kuota/pengaturan platform). */
  waiting_room_active?: boolean;
  /** Mode waiting room — hanya untuk admin/promotor. */
  waiting_room?: WaitingRoomMode;
  ticket_types: { id: string; name: string; price: number; quota: number; remaining: number; max_per_account: number; sale_starts_at: string | null; sale_ends_at?: string | null; presale: boolean }[];
}
export type TicketRefundReason = 'event_cancelled' | 'rescheduled' | 'buyer_request' | 'late_payment' | 'admin';
/** Jejak refund sebuah order tiket (null bila tidak pernah direfund). */
export interface OrderRefund {
  status: 'PENDING' | 'COMPLETED' | 'FAILED' | 'REVIEW';
  reason: TicketRefundReason;
  pct: number | null;
  amount: number | null;
  requested_at: string | null;
  refunded_at: string | null;
}
export interface RefundQuote {
  eligible: boolean;
  reason: TicketRefundReason | null;
  pct: number;
  refund_fee: boolean;
  amount: number;
  deadline: string | null;
  message: string;
}
export interface Order {
  id: string;
  event_id: string;
  status: 'RESERVED' | 'PAID' | 'EXPIRED' | 'CANCELLED' | 'REFUNDED';
  total: number;
  reserved_until: string;
  invoice_id: string;
  items: { ticket_type_id: string; name: string; quantity: number; price: number }[];
  refund: OrderRefund | null;
}
export interface Ticket {
  id: string;
  order_id: string;
  event: EventSummary;
  type_name: string;
  status: 'VALID' | 'CHECKED_IN' | 'REFUNDED';
  holder_name: string;
  checked_in_at: string | null;
  refund: OrderRefund | null;
}
/** Baris antrean refund di back office. */
export interface AdminRefundRow {
  order_id: string;
  user_id: string;
  holder_name: string;
  total: number;
  order_status: Order['status'];
  event: { id: string; title: string; starts_at: string; status: string };
  note: string | null;
  refund: OrderRefund;
}

export interface Notification {
  id: string;
  category: string;
  title: string;
  body: string;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

// ---- Platform (Super Admin, docs/API.md §9) ----
export interface PlatformOverview {
  generated_at: string;
  services: { name: string; ok: boolean; latency_ms: number | null; uptime_s: number | null; memory_mb: number | null; settings_loaded_at: string | null; metrics: Record<string, number | string> }[];
  kpis: {
    users_total: number;
    users_7d: number;
    artists: number;
    orgs: number;
    tracks_live: number;
    releases_in_review: number;
    streams_today: number;
    streams_28d: number;
    bookings_active: number;
    bookings_settled: number;
    gmv_offair: number;
    escrow_held: number;
    tickets_sold: number;
    ticket_gmv: number;
    kyc_pending: number;
    disputes_open: number;
    disputes_escalated?: number;
  };
  bus: { events_total: number; max_lag: number; dead_letters: number };
  storage: { disk_used_pct: number; disk_free_bytes: number; db_bytes: number; uploads_bytes: number; backups_bytes: number; last_backup_at: string | null; warning: boolean };
  alerts: { level: 'info' | 'warning' | 'critical'; message: string; href: string | null }[];
  settings_version: number;
  maintenance: boolean;
}

export type BucketName = 'uploads' | 'backups' | 'live' | 'branding';
/** Kartu bucket. `browsable:false` (invoices, contracts) = dokumen pribadi/hukum: hanya statistik, tidak ada penjelajah/unduhan. */
export interface StorageBucketCard {
  name: BucketName | 'invoices' | 'contracts';
  description: string;
  path: string | null;
  files: number;
  bytes: number;
  quota_bytes: number | null;
  used_pct: number | null;
  by_type: { type: string; files: number; bytes: number }[];
  browsable: boolean;
  status: 'ok' | 'unreachable';
  driver?: 'local' | 's3' | null;
  latest_at?: string | null;
  bucket?: string | null;
  prefix?: string | null;
}
export type S3UsageStatus = 'ok' | 'list_denied' | 'error' | 'never';
export interface S3Usage {
  bucket: string;
  endpoint_host: string;
  services: string[];
  used_bytes: number;
  objects: number;
  by_prefix: { prefix: string; bytes: number; objects: number }[];
  quota_bytes: number | null;
  used_pct: number | null;
  warn_pct: number;
  over_warn: boolean;
  measured_at: string | null;
  last_ok_at: string | null;
  duration_ms: number | null;
  /** true = angka adalah batas bawah (batas halaman/waktu hitung tercapai). */
  partial: boolean;
  status: S3UsageStatus;
  error?: string;
}
export interface StorageOverview {
  disk: { path: string; total_bytes: number; used_bytes: number; free_bytes: number; used_pct: number; warn_pct: number };
  buckets: StorageBucketCard[];
  database: {
    total_bytes: number;
    schemas: { schema: string; service: string; bytes: number; tables: number; rows_est: number }[];
    largest_tables: { schema: string; table: string; bytes: number; rows_est: number }[];
  };
  bus: { events: number; bytes: number; oldest_at: string | null; prunable: number };
  retention: { bus_days: number; idempotency_days: number };
  trend: { at: string; disk_used_bytes: number; db_bytes: number; uploads_bytes: number; backups_bytes: number; s3_used_bytes?: number | null }[];
  s3?: S3Usage[];
  s3_measuring?: boolean;
}
export interface StoredFile {
  bucket: BucketName;
  key: string;
  size: number;
  content_type: string | null;
  modified_at: string;
  url: string | null;
  /** null = tidak diperiksa (mis. bucket backups). */
  referenced: boolean | null;
}
export interface StoredFilePage {
  data: StoredFile[];
  next_cursor: string | null;
  total_files: number;
  total_bytes: number;
}
export interface Backup {
  id: string;
  filename: string;
  status: 'RUNNING' | 'COMPLETED' | 'FAILED';
  size_bytes: number | null;
  sha256: string | null;
  trigger: 'manual' | 'schedule';
  note: string | null;
  error: string | null;
  started_at: string;
  finished_at: string | null;
  created_by: string | null;
}
export interface BackupsResponse {
  data: Backup[];
  schedule: { enabled: boolean; interval_hours: number; keep: number; next_run_at: string | null };
}
export interface DeadLetter {
  group: string;
  event_id: string;
  topic: string;
  error: string;
  attempts: number;
  failed_at: string;
  retry_requested_at: string | null;
}
export interface BusOverview {
  topics: { topic: string; events: number; last_at: string | null }[];
  consumers: { group: string; topic: string; last_seq: number; head_seq: number; lag: number }[];
  dead_letters: DeadLetter[];
}
export interface SettingsResponse {
  version: number;
  values: Record<string, unknown>;
  meta: Record<string, { updated_by: string | null; updated_at: string | null }>;
}
export interface SettingsHistoryItem {
  id: string;
  key: string;
  old_value: unknown;
  new_value: unknown;
  reason: string;
  by_user_id: string | null;
  by_name: string | null;
  created_at: string;
}
export interface PlatformConfig {
  version: number;
  /** Kunci publik registri (bertitik, mis. `general.announcement`) → nilai. */
  settings: Record<string, unknown>;
}
export type AdminUser = Me & { admin_role: string | null; suspended_at: string | null };

// ---- Live Streaming (docs/API.md §10) ----
export type LiveStatus = 'SCHEDULED' | 'LIVE' | 'INTERRUPTED' | 'ENDED';
export type LiveAccess = 'PUBLIC' | 'TICKET';
export interface LiveStream {
  id: string;
  title: string;
  description: string | null;
  status: LiveStatus;
  access: LiveAccess;
  event: { id: string; slug: string; title: string; city: string; starts_at: string } | null;
  artist: { id: string; name: string; slug: string; image_url: string | null } | null;
  org: { id: string; name: string; type: OrgType };
  cover_url: string | null;
  scheduled_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  ended_reason: string | null;
  /** Penonton aktif (heartbeat ≤ 30 dtk). */
  viewers: number;
  peak_viewers: number;
  total_views: number;
  ingest: 'rtmp' | 'browser' | 'demo' | null;
  chat_enabled: boolean;
  is_demo: boolean;
  /** Hanya untuk anggota org pemilik / admin: 4 karakter terakhir stream key. */
  key_hint?: string;
}
export type LiveAccessReason = null | 'login_required' | 'ticket_required' | 'not_live';
export type LiveStreamDetail = LiveStream & { can_watch: boolean; access_reason: LiveAccessReason; tip?: { donation_url: string; alert_seconds: number } | null };
export interface LivePlayback {
  hls_url: string;
  expires_at: string;
}
export interface LiveTip {
  id: number;
  donor_name: string;
  message: string;
  amount_idr: number;
  test: boolean;
  created_at: string;
}
export interface LiveChatMessage {
  id: number;
  user_id: string | null;
  /** TIP_ALERT = saweran Saweria (tanpa pengguna). */
  type?: 'TEXT' | 'TIP_ALERT';
  tip?: LiveTip;
  display_name: string;
  body: string;
  created_at: string;
  mine: boolean;
}
export interface LiveChatPage {
  data: LiveChatMessage[];
  last_id: number | null;
  chat_enabled: boolean;
  slowmode_s: number;
  alert_seconds?: number;
}
export interface StreamHealth {
  status: LiveStatus;
  ingest: LiveStream['ingest'];
  uptime_s: number;
  bitrate_kbps: number | null;
  last_segment_at: string | null;
  segment_age_s: number | null;
  transcoder: 'idle' | 'starting' | 'running' | 'restarting' | 'failed';
  restarts: number;
  /** Audio HLS: `copy` = AAC sumber disalin, `encode` = di-encode ulang ke AAC; null bila transcoder belum berjalan. */
  audio?: 'copy' | 'encode' | null;
  viewers: number;
  warnings: string[];
}
export interface LiveKeyInfo {
  stream_key: string;
  rtmp_url: string;
  rtmp_server: string;
}

// ---- Iklan — kebijakan penayangan tier Gratis (docs/API.md §11) ----
export type { AdBreakOutcome, AdCategory, AdCategoryTier, AdPlacement, AdType } from '@rave/domain/ads';

export interface AdCreative {
  impression_id: string;
  campaign_id: string;
  type: AdType;
  advertiser: string;
  title: string;
  body: string | null;
  image_url: string | null;
  audio_url: string | null;
  click_url: string | null;
  cta_label: string | null;
  /** Warna latar kartu display bila tanpa gambar. */
  theme_color: string | null;
  duration_s: number;
  /** null = tidak bisa dilewati. */
  skippable_after_s: number | null;
  label: 'Iklan' | 'Dari RAVE';
  is_house: boolean;
}
export interface AdBreakRequest {
  placement: AdPlacement;
  content?: { kind: 'track' | 'episode'; id: string; genres?: string[]; content_warning?: boolean; premium?: boolean };
}
export interface AdBreakResponse {
  break_id: string | null;
  ads: AdCreative[];
  outcome: AdBreakOutcome;
  reason: string;
}
export type AdImpressionEvent = 'start' | 'complete' | 'skip' | 'click';

export type CampaignStatus = 'DRAFT' | 'PENDING_REVIEW' | 'APPROVED' | 'REJECTED' | 'PAUSED' | 'ENDED';
export interface CampaignStats {
  impressions: number;
  completes: number;
  skips: number;
  clicks: number;
  ctr: number;
  completion_rate: number;
}
export interface Campaign {
  id: string;
  advertiser: string;
  name: string;
  category: AdCategory;
  license_ref: string | null;
  type: AdType;
  title: string;
  body: string | null;
  image_url: string | null;
  audio_url: string | null;
  click_url: string | null;
  cta_label: string | null;
  theme_color: string | null;
  duration_s: number;
  target_genres: string[];
  target_cities: string[];
  start_at: string;
  end_at: string | null;
  max_impressions: number | null;
  /** 1..10 */
  priority: number;
  is_house: boolean;
  status: CampaignStatus;
  review_note: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  created_by_name: string | null;
  created_at: string;
  stats: CampaignStats;
}
/** Field kampanye yang dapat ditulis (POST/PATCH) + `submit` untuk langsung mengajukan tinjauan. */
export type CampaignInput = Pick<Campaign, 'advertiser' | 'name' | 'category' | 'type' | 'title' | 'duration_s'> &
  Partial<
    Pick<
      Campaign,
      | 'license_ref'
      | 'body'
      | 'image_url'
      | 'audio_url'
      | 'click_url'
      | 'cta_label'
      | 'theme_color'
      | 'target_genres'
      | 'target_cities'
      | 'start_at'
      | 'end_at'
      | 'max_impressions'
      | 'priority'
      | 'is_house'
    >
  > & { submit?: boolean };

export interface AdsOverview {
  kpis: {
    impressions: number;
    completes: number;
    clicks: number;
    ctr: number;
    completion_rate: number;
    fill_rate: number;
    breaks: number;
    active_campaigns: number;
    pending_review: number;
  };
  by_day: { date: string; impressions: number; clicks: number; breaks: number }[];
  outcomes: { outcome: AdBreakOutcome | string; label: string; n: number }[];
  top_campaigns: Campaign[];
  policy: {
    fixed_rules: string[];
    categories: { key: AdCategory; label: string; tier: AdCategoryTier; license: string | null; blocked: boolean }[];
    /** Nilai pengaturan grup `ads` (baca-saja; untuk peninjau yang bukan Super Admin). */
    settings?: Record<string, unknown>;
  };
}
export interface AdSimulateInput {
  premium: boolean;
  anonymous?: boolean;
  consent?: boolean;
  placement: AdPlacement;
  premium_content?: boolean;
  content_warning?: boolean;
  streams_today: number;
  streams_since_break: number;
  minutes_since_break: number | null;
  ads_last_hour: number;
  city?: string;
  genres?: string[];
}
export interface AdSimulateResult {
  outcome: AdBreakOutcome;
  label: string;
  slots: number;
  trace: { rule: string; pass: boolean; detail: string }[];
  eligible_campaigns: { id: string; name: string; advertiser: string; is_house: boolean; reason: string | null }[];
}

// ---------- RAVE Pro (langganan B2B organisasi) ----------
export type ProPlan = 'STARTER' | 'PRO' | 'LABEL';
export type BillingCycle = 'MONTHLY' | 'YEARLY';
export interface ProFeatures {
  reducedTakeRate: boolean;
  insights: boolean;
  insightsMaxDays: number;
  csvExport: boolean;
  counterpartBreakdown: boolean;
  proBadge: boolean;
  prioritySupport: boolean;
  dedicatedManager: boolean;
}
export interface ProCatalog {
  enabled: boolean;
  currency: 'IDR';
  ppn_pct: number;
  yearly_discount_pct: number;
  grace_days: number;
  renewal_invoice_days: number;
  take_rate: {
    standard: { promotor_service_fee_pct: number; artist_commission_pct: number };
    pro: { promotor_service_fee_pct: number; artist_commission_pct: number };
  };
  free_roster: number;
  plans: { plan: ProPlan; label: string; monthly: number; yearly: number; roster_limit: number; features: ProFeatures }[];
}
export interface ProSubscription {
  org_id: string;
  org_name: string;
  org_type: OrgType;
  plan: ProPlan;
  plan_label: string;
  cycle: BillingCycle;
  status: 'ACTIVE' | 'PAST_DUE' | 'EXPIRED' | 'CANCELLED';
  source: 'PAID' | 'COMPLIMENTARY';
  entitled: boolean;
  current_period_start: string;
  current_period_end: string;
  grace_until: string | null;
  auto_renew: boolean;
  cancel_at_period_end: boolean;
  next_plan: ProPlan | null;
  next_cycle: BillingCycle | null;
  started_at: string;
  features: ProFeatures | null;
}
export interface ProOrder {
  id: string;
  kind: 'NEW' | 'RENEWAL' | 'UPGRADE' | 'COMPLIMENTARY';
  plan: ProPlan;
  cycle: BillingCycle;
  status: 'PENDING' | 'PAID' | 'EXPIRED' | 'VOID';
  subtotal: number;
  credit: number;
  ppn_pct: number;
  ppn: number;
  total: number;
  period_start: string | null;
  period_end: string | null;
  created_at: string;
  paid_at: string | null;
  note: string | null;
  invoice: Invoice | null;
}
export interface ProOrgState {
  org_id: string;
  eligible: boolean;
  can_manage: boolean;
  subscription: ProSubscription | null;
  pending_order: ProOrder | null;
  orders: ProOrder[];
  catalog: ProCatalog;
}
export interface ProQuote {
  plan: ProPlan;
  cycle: BillingCycle;
  subtotal: number;
  credit: number;
  ppn_pct: number;
  ppn: number;
  total: number;
  mode: 'NEW' | 'UPGRADE' | 'SCHEDULE' | 'CURRENT';
}
export interface ProInsights {
  org: { id: string; name: string; type: OrgType; plan: ProPlan; plan_label: string };
  side: 'promotor' | 'artist';
  days: number;
  max_days: number;
  features: { csv_export: boolean; partners: boolean };
  kpis: {
    inquiries: number;
    won: number;
    lost: number;
    open: number;
    cancelled: number;
    disputed: number;
    win_rate_pct: number | null;
    gmv: number;
    avg_fee: number;
    avg_budget: number;
    pipeline: number;
    median_days_to_sign: number | null;
    take_rate_saved: number;
  };
  monthly: { month: string; inquiries: number; won: number; gmv: number }[];
  by_city: { city: string; inquiries: number; won: number; gmv: number }[];
  by_category: { category: string; inquiries: number; won: number; avg_fee: number }[];
  roster: { artist_id: string; name: string; inquiries: number; won: number; gmv: number; avg_fee: number; win_rate_pct: number | null }[];
  partners: { org_id: string; name: string; inquiries: number; won: number; gmv: number; cancelled: number }[] | null;
  generated_at: string;
}
export interface AdminProRow extends ProSubscription {
  paid_orders: number;
  lifetime_value: number;
  paid_subtotal: number;
  cancel_reason: string | null;
}
export interface AdminProSummary {
  active: number;
  past_due: number;
  complimentary: number;
  ending_soon: number;
  churn_30d: number;
  mrr: number;
  revenue_30d: number;
  by_plan: Record<ProPlan, number>;
}

// ---------- Royalti streaming ----------
export interface RoyaltyStatementRow {
  period: string;
  gross: number;
  reserve: number;
  withholding: number;
  carry_in: number;
  payable: number;
  carry_out: number;
  tracks: number;
  streams: number;
  issued_at: string | null;
}
export interface RoyaltyOverview {
  data: RoyaltyStatementRow[];
  summary: { lifetime_payable: number; lifetime_gross: number; reserve_pending: number; next_reserve_release: string | null; carry_forward: number; held: number };
  held_tracks: { period: string; track_id: string; title: string; total: number; held_reason: 'SPLIT_PENDING' | 'NO_RIGHTS' | 'NO_PAYEE' }[];
  next: { period: string; status: 'DRAFT' | 'APPROVED' | null; statement_day: number };
  params: { rightsholder_share_pct: number; publishing_share_pct: number; reserve_pct: number; reserve_release_months: number; min_payable: number; withholding_pct: number };
}
export interface RoyaltyStatementDetail {
  period: string;
  party: { id: string; name: string; type: 'org' | 'user' };
  published_at: string;
  model: 'user_centric' | 'pro_rata';
  params: { rightsholder_share_pct: number; publishing_share_pct: number; reserve_pct: number; withholding_pct: number };
  totals: { gross: number; reserve: number; withholding: number; carry_in: number; payable: number; carry_out: number; streams: number; tracks: number };
  by_source: { premium: number; ads: number; pool: number };
  by_city: { city: string; amount: number }[];
  lines: { track_id: string; title: string; isrc: string | null; artist_name: string; type: 'MASTER' | 'PUBLISHING'; pct: number; streams: number; premium: number; ads: number; pool: number; total: number; source_period: string; released_from_hold: boolean }[];
}
export interface RoyaltyAnomaly {
  kind: string;
  severity: 'info' | 'warn';
  message: string;
  ref?: string;
}
export interface RoyaltyPeriod {
  period: string;
  status: 'DRAFT' | 'APPROVED' | 'PUBLISHED';
  model: 'user_centric' | 'pro_rata';
  params: { rightsholder_share_pct: number; publishing_share_pct: number; reserve_pct: number; withholding_pct: number; min_payable: number; hybrid_floor: number };
  revenue: { source: 'billing' | 'estimate'; premium_auto: number; premium: number; premium_override: boolean; ads: number; attributed: number };
  rightsholder_pool: number;
  distributed: number;
  held: number;
  unclaimed: number;
  released_held: number;
  streams: number;
  listeners: { total: number; direct: number; pooled: number; premium: number };
  excluded: { streams: number; listeners: number };
  tracks: number;
  parties: number;
  anomalies: RoyaltyAnomaly[];
  reopened?: { at: string; by: string | null; count: number } | null;
  note: string | null;
  computed: { at: string; by: string; by_id: string | null } | null;
  approved: { at: string; by: string } | null;
  published_at: string | null;
}
export interface RoyaltyPeriodDetail extends RoyaltyPeriod {
  top_tracks: { track_id: string; title: string; isrc: string | null; artist_name: string; streams: number; listeners: number; premium: number; ads: number; pool: number; total: number; held_reason: string | null; per_stream: number | null }[];
  statements: { party_key: string; party_type: 'org' | 'user'; party_id: string; party_name: string; gross: number; reserve: number; withholding: number; carry_in: number; payable: number; carry_out: number; tracks: number; streams: number }[];
  unclaimed_parties: { party_email: string; party_name: string; total: number; tracks: number }[];
  lmkn_missing: string[];
}
