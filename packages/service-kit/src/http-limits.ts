/**
 * Batas panjang satu parameter path (`/:slug`, `/:id`) untuk semua service. Bawaan Fastify 100 karakter → 414 untuk
 * slug berita s.d. NEWS_LIMITS.slug (120) atau token bertanda tangan. 300 cukup lapang untuk slug/token yang ada,
 * tetap jauh di bawah batas URL proxy (nginx 8 KB) dan murah bagi router.
 */
export const MAX_PARAM_LENGTH = 300;
