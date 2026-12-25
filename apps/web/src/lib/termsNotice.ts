/** Keputusan tampil pemberitahuan S&K (murni, bisa dites): lihat components/TermsReaccept. */
export function shouldShowTermsNotice(o: {
  required: boolean | undefined;
  version: string | undefined;
  dismissed: string | null;
  pathname: string;
  placement: 'overlay' | 'inline';
  inlineHost: boolean;
}): boolean {
  if (!o.required || !o.version || o.dismissed === o.version) return false;
  if (o.pathname === '/ketentuan' || o.pathname === '/privasi') return false;
  // Shell fan merender strip sendiri (tidak menutupi navigasi/pemutar): overlay global mengalah.
  if (o.placement === 'overlay' && o.inlineHost) return false;
  return true;
}
