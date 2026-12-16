// Live view on the phone: the Mac's screen, read-only, a few frames a second. An experimental feature, shown only
// behind /remote with Settings > Experimental features on. Frames are fetched only while the view is open and the
// page is visible; closing it or leaving the page stops them.
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { Icon } from "@opencode/ui/icon"
import { IconButton } from "@opencode/ui/icon-button"
import { createSignal, onCleanup, onMount, Show } from "solid-js"
import { friendlyError, httpError, UNREACHABLE } from "./errors"
import { nextDelay } from "./live-pace"
import { getSettings, localcodeAvailable } from "./sheet"

const FRAME = "/localcode/live/frame"

/** The header button: only on the phone, with LocalCode reachable and Experimental features on. */
export function LiveViewButton() {
  const dialog = useDialog()
  // Signals, not a resource: a check still on its way must never suspend the header around it.
  const [shown, setShown] = createSignal(false)
  onMount(() => {
    void localcodeAvailable()
      .then((available) => (available ? getSettings().then((settings) => settings.experimental === true) : false))
      .then(setShown, () => setShown(false))
  })
  return (
    <Show when={shown()}>
      <IconButton
        data-action="localcode-live-view"
        icon={<Icon name="monitor" />}
        variant="ghost-muted"
        size="large"
        class="shrink-0"
        aria-label="Live view of your Mac's screen"
        onClick={() => dialog.show(() => <DialogLiveView />)}
      />
    </Show>
  )
}

export function DialogLiveView() {
  const [src, setSrc] = createSignal<string>()
  const [error, setError] = createSignal<string>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let controller: AbortController | undefined
  let closed = false

  const stop = () => {
    clearTimeout(timer)
    timer = undefined
    controller?.abort()
    controller = undefined
  }

  const show = (url: string) => {
    const previous = src()
    setSrc(url)
    setError(undefined)
    if (previous) URL.revokeObjectURL(previous)
  }

  const tick = async () => {
    timer = undefined
    if (closed || document.visibilityState !== "visible") return
    controller = new AbortController()
    const started = performance.now()
    let ok = false
    try {
      const res = await fetch(FRAME, { credentials: "same-origin", cache: "no-store", signal: controller.signal })
      if (res.ok && (res.headers.get("content-type") ?? "").startsWith("image/")) {
        show(URL.createObjectURL(await res.blob()))
        ok = true
      } else {
        const body = (await res.json().catch(() => undefined)) as { error?: string } | undefined
        setError(body?.error ? friendlyError(body.error) : httpError(res.status))
      }
    } catch {
      if (closed || controller?.signal.aborted) return
      setError(UNREACHABLE)
    }
    controller = undefined
    if (closed || document.visibilityState !== "visible") return
    timer = setTimeout(() => void tick(), nextDelay({ elapsedMs: performance.now() - started, ok }))
  }

  const onVisibility = () => {
    if (document.visibilityState !== "visible") return stop()
    if (!timer && !controller) void tick()
  }

  onMount(() => {
    document.addEventListener("visibilitychange", onVisibility)
    void tick()
  })
  onCleanup(() => {
    closed = true
    stop()
    document.removeEventListener("visibilitychange", onVisibility)
    const last = src()
    if (last) URL.revokeObjectURL(last)
  })

  return (
    <Dialog size="x-large" fit>
      <DialogHeader>
        <DialogTitleGroup title="Live view" description="Your Mac's screen, as it is now. View only." />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-live-view" class="flex flex-col gap-2 px-4 pb-4 text-[14px] leading-5">
          <Show when={error()}>{(text) => <span class="text-v2-text-text-critical">{text()}</span>}</Show>
          <Show
            when={src()}
            fallback={
              <Show when={!error()}>
                <span class="text-v2-text-text-muted">Connecting to your Mac…</span>
              </Show>
            }
          >
            {(url) => (
              <img
                src={url()}
                alt="Your Mac's screen"
                class="block w-full h-auto rounded-[6px]"
                style={{ "object-fit": "contain", "max-height": "75vh" }}
              />
            )}
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
