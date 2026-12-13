/** Tanggal hari ini (YYYY-MM-DD) di zona WIB (Asia/Jakarta, UTC+7, tanpa DST), apa pun zona browser. */
export const todayWib = (now: number = Date.now()): string => new Date(now + 7 * 3600_000).toISOString().slice(0, 10);
