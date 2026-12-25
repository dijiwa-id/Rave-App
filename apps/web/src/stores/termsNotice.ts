import { create } from 'zustand';

const SEEN_KEY = 'rave.terms_notice_seen';
const read = () => {
  try {
    return localStorage.getItem(SEEN_KEY);
  } catch {
    return null;
  }
};

interface TermsNoticeState {
  /** Versi S&K yang pemberitahuannya sudah ditutup (tersimpan di localStorage). */
  dismissed: string | null;
  /** true bila shell (FanLayout) merender strip dalam alur layout — overlay global lalu tidak dirender. */
  inlineHost: boolean;
  dismiss: (version: string) => void;
  setInlineHost: (v: boolean) => void;
}

export const useTermsNotice = create<TermsNoticeState>((set) => ({
  dismissed: read(),
  inlineHost: false,
  dismiss: (version) => {
    try {
      localStorage.setItem(SEEN_KEY, version);
    } catch {
      /* penyimpanan diblokir — cukup tutup untuk sesi ini */
    }
    set({ dismissed: version });
  },
  setInlineHost: (inlineHost) => set({ inlineHost }),
}));
