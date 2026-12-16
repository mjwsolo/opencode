// How often Live view asks the Mac for a frame: about three a second on a quick connection, slower when frames take
// longer to arrive, and a few seconds apart after a failure so a sleeping Mac is not asked over and over. The Mac
// caps capture at five a second for every phone together.

export const TARGET_MS = 333
export const MIN_GAP_MS = 100
export const MAX_GAP_MS = 2_000
export const RETRY_MS = 3_000

/** Milliseconds to wait before the next frame, given how long the last one took and whether it arrived. */
export function nextDelay(input: { readonly elapsedMs: number; readonly ok: boolean }) {
  if (!input.ok) return RETRY_MS
  // A slow frame means a slow link or a busy Mac: leave a gap as long as half the frame took, so the phone never
  // spends all its time downloading.
  const gap = Math.max(TARGET_MS - input.elapsedMs, input.elapsedMs / 2, MIN_GAP_MS)
  return Math.min(Math.round(gap), MAX_GAP_MS)
}
