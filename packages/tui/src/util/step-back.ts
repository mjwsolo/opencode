/**
 * Esc on a sub-screen (import) returns to the screen that opened it, while finishing the sub-screen
 * (an install, an import) closes everything. Opening a sub-screen arms the step back; finishing disarms it.
 */
let armed = false

export const armStepBack = () => void (armed = true)
export const finishStepBack = () => void (armed = false)

/**
 * The onClose for dialog.replace: reopens `back` on the next tick when the sub-screen was left with Esc. A sub-screen
 * replaced by its own next step (a confirm, a prompt) also runs this; then a dialog is still open and nothing reopens.
 */
export function stepBack(reopen: () => void, open: () => boolean) {
  return () => {
    if (!armed) return
    // The dialog stack pops right after this callback: reopen in the same turn of the event loop (a microtask), so no
    // keystroke typed after Esc can reach the prompt behind in between.
    queueMicrotask(() => {
      if (!armed || open()) return
      armed = false
      reopen()
    })
  }
}
