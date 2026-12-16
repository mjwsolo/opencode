// Above the phone's composer: what the Mac's model is doing when it cannot answer yet (no model, loading, downloading,
// failed to load, Mac unreachable), in plain words with the one action that fixes it. Without this a message sent
// while the model was down came back as "connection refused". Shown only behind /remote; hidden when the model is ready.
// When the Mac itself stops answering (asleep, LocalCode quit, sharing stopped) it says so, and goes away by itself when
// the Mac is back; the chat then catches up on its own (the event stream reconnects and reloads the transcript).
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { ModelSelection } from "@/providers/models/selection"
import { modelNotice, type ModelState } from "./errors"
import { detectPhone, onPhone, reachMac } from "./phone"
import { noteStatus } from "./loaded"

export function LocalCodeModelNotice(props: { model?: ModelSelection }) {
  const dialog = useDialog()
  const [models, setModels] = createSignal(false)
  const on = () => models() || onPhone()
  const [st, setSt] = createSignal<ModelState>()
  const [unreachable, setUnreachable] = createSignal(false)
  const [since, setSince] = createSignal<number>()
  const [now, setNow] = createSignal(Date.now())
  let failures = 0
  let misses = 0
  let probing = false

  // The Mac itself: two probes in a row without any answer is a Mac that cannot be reached.
  const probe = () => {
    if (probing) return
    probing = true
    void reachMac()
      .then((ok) => {
        misses = ok ? 0 : misses + 1
        if (ok && !models()) setUnreachable(false)
        if (misses >= 2) setUnreachable(true)
      })
      .finally(() => (probing = false))
  }

  const read = () =>
    // A sleeping Mac never answers at all, so the poll gives up after a few seconds instead of hanging.
    fetch("/localcode/status", { credentials: "same-origin", cache: "no-store", signal: AbortSignal.timeout(5000) })
      .then((res) => (res.ok ? (res.json() as Promise<ModelState>) : Promise.reject(new Error(String(res.status)))))
      .then(
        (next) => {
          failures = 0
          setUnreachable(false)
          setSt(next)
          // The composer follows the Mac's loaded model, switched here, on the Mac or in another window (loaded.ts).
          noteStatus(next)
        },
        // One missed poll is a hiccup; two in a row is a Mac that cannot be reached.
        () => setUnreachable(++failures >= 2),
      )

  void detectPhone()
  void import("./sheet").then(({ localcodeAvailable }) =>
    localcodeAvailable().then((ok) => {
      setModels(ok)
      if (ok) void read()
    }),
  )
  const timer = setInterval(() => {
    setNow(Date.now())
    if (!on()) return
    // Faster while something is changing, slower while all is well.
    const busy = (models() && st()?.state !== "ready") || unreachable()
    if (!busy && Math.round(Date.now() / 1000) % 6 !== 0) return
    if (models()) void read()
    else probe()
  }, 1000)
  onCleanup(() => clearInterval(timer))
  createEffect(() => {
    const loading = st()?.state === "loading"
    if (loading && since() === undefined) setSince(Date.now())
    if (!loading && since() !== undefined) setSince(undefined)
  })

  const notice = () =>
    on() ? modelNotice(models() ? st() : undefined, { unreachable: unreachable(), since: since(), now: now() }) : undefined
  const open = (start: "models" | "server") =>
    void import("./sheet").then(({ DialogLocalCode }) =>
      dialog.show(() => <DialogLocalCode model={props.model} start={start} />),
    )

  return (
    <Show when={notice()}>
      {(n) => (
        <div
          data-component="localcode-model-notice"
          role="status"
          class="mx-auto mb-2 flex w-full max-w-[var(--composer-max-width,48rem)] items-center gap-3 rounded-[8px] bg-v2-background-bg-layer-02 px-3 py-2 text-[14px] leading-5"
        >
          <span
            class="min-w-0 flex-1"
            classList={{
              "text-v2-text-feedback-danger-base": n().tone === "danger",
              "text-v2-text-text-base": n().tone !== "danger",
            }}
          >
            {n().text}
          </span>
          <Show when={n().action}>
            {(action) => (
              <Button variant="ghost" size="small" onClick={() => open(action())}>
                {action() === "server" ? "Model server" : "Models"}
              </Button>
            )}
          </Show>
        </div>
      )}
    </Show>
  )
}
