/** Posisi popup (InfoTip/Tooltip): di atas jangkar bila muat, kalau tidak di bawah; horizontal dijepit ke viewport. */
export const TIP_GAP = 8;
export const TIP_EDGE = 8;
export interface Box { left: number; top: number; width: number; height: number }
export function placeTip(anchor: { left: number; top: number; width: number; bottom: number }, tip: { width: number; height: number }, viewportWidth: number): { left: number; top: number } {
  let left = anchor.left + anchor.width / 2 - tip.width / 2;
  left = Math.max(TIP_EDGE, Math.min(left, viewportWidth - tip.width - TIP_EDGE));
  const above = anchor.top - tip.height - TIP_GAP;
  return { left, top: above >= TIP_EDGE ? above : anchor.bottom + TIP_GAP };
}
