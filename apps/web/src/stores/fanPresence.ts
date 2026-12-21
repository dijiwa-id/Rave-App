/** Apakah pengguna sedang di luar FanLayout (dasbor/admin/landing). Modul tanpa impor agar bebas siklus (dipakai stores/ads). */
let away = false;
export const isFanAway = () => away;
export const setFanAway = (v: boolean) => { away = v; };
let adStartedAway = false;
/** Iklan dimulai (dijeda) saat di luar FanLayout → dilanjutkan sekali saat kembali. */
export const markAdStartedAway = () => { adStartedAway = true; };
export const takeAdStartedAway = () => { const v = adStartedAway; adStartedAway = false; return v; };
