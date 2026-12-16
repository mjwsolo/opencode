// Above the phone's composer: what the Mac's model is doing when it cannot answer yet (no model, loading, downloading,
// failed to load, Mac unreachable), in plain words with the one action that fixes it. Without this a message sent
// while the model was down came back as "connection refused". Shown only behind /remote; hidden when the model is ready.
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { createEffect, createSignal, onCleanup, Show } from "solid-js"
import type { ModelSelection } from "@/providers/models/selection"
import { modelNotice, type ModelState } from "./errors"

export function LocalCodeModelNotice(props: { model?: ModelSelection }) {
  const dialog = useDialog()
  const [on, setOn] = createSignal(false)
  const [st, setSt] = createSignal<ModelState>()
  const [unreachable, setUnreachable] = createSignal(false)
  const [since, setSince] = createSignal<number>()
  const [now, setNow] = createSignal(Date.now())
  let failures = 0

  const read = () =>
    fetch("/localcode/status", { credentials: "same-origin", cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<ModelState>) : Promise.reject(new Error(String(res.status)))))
      .then(
        (next) => {
          failures = 0
          setUnreachable(false)
          setSt(next)
        },
        // One missed poll is a hiccup; two in a row is a Mac that cannot be reached.
        () => setUnreachable(++failures >= 2),
      )

  void import("./sheet").then(({ localcodeAvailable }) =>
    localcodeAvailable().then((ok) => {
      setOn(ok)
      if (ok) void read()
    }),
  )
  const timer = setInterval(() => {
    setNow(Date.now())
    if (!on()) return
    // Faster while something is changing, slower while all is well.
    const busy = st()?.state !== "ready" || unreachable()
    if (busy || Math.round(Date.now() / 1000) % 6 === 0) void read()
  }, 1000)
  onCleanup(() => clearInterval(timer))
  createEffect(() => {
    const loading = st()?.state === "loading"
    if (loading && since() === undefined) setSince(Date.now())
    if (!loading && since() !== undefined) setSince(undefined)
  })

  const notice = () => (on() ? modelNotice(st(), { unreachable: unreachable(), since: since(), now: now() }) : undefined)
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
