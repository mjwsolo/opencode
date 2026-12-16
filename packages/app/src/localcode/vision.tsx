// Images on the phone, as on the Mac: a model downloads with its image support, and when an image is added while the
// loaded model has none yet, LocalCode offers it with its size (the Mac's image guard and /vision). Nothing downloads
// without the tap; until then the image goes to the model as a file it cannot see.
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, Show } from "solid-js"
import { showToast } from "@/shell/notifications/toast"
import { friendlyError, UNREACHABLE } from "./errors"

type VisionStatus = {
  current?: string | null
  vision?: boolean
  vision_available?: boolean
  vision_size_gb?: number
  state?: string
}

const asked = new Set<string>()

/** Called when an image is added and the selected model does not take images. Asks once per model per page load. */
export async function offerVision(dialog: ReturnType<typeof useDialog>) {
  const { localcodeAvailable } = await import("./sheet")
  if (!(await localcodeAvailable())) return
  const st = await fetch("/localcode/status", { credentials: "same-origin", cache: "no-store" })
    .then((res) => (res.ok ? (res.json() as Promise<VisionStatus>) : undefined))
    .catch(() => undefined)
  if (!st?.current || st.vision || asked.has(st.current)) return
  asked.add(st.current)
  if (!st.vision_available) {
    showToast({
      title: `${st.current} cannot read images`,
      description: "The image is sent as a file it cannot see. To ask about images, pick a model marked Text & Images in Models.",
    })
    return
  }
  dialog.show(() => <DialogVision status={st} />)
}

function DialogVision(props: { status: VisionStatus }) {
  const dialog = useDialog()
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const size = () => `${(props.status.vision_size_gb ?? 0).toFixed(1)} GB`
  const install = async () => {
    setBusy(true)
    setError("")
    try {
      const res = await fetch("/localcode/vision/install", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}",
      }).catch(() => undefined)
      if (!res) throw new Error(UNREACHABLE)
      const body = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok || body.error) throw new Error(friendlyError(body.error ?? `error ${res.status}`))
      dialog.close()
      showToast({
        title: "Downloading image support",
        description: "The model reloads when it is done; follow it in Models. Send the image again then.",
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setBusy(false)
    }
  }
  const models = () =>
    void import("./sheet").then(({ DialogLocalCode }) => dialog.show(() => <DialogLocalCode start="models" />))
  return (
    <Dialog size="normal" fit>
      <DialogHeader>
        <DialogTitleGroup title="Let this model read images?" />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-vision-offer" class="flex flex-col gap-3 px-4 pb-4 text-[14px] leading-5">
          <span class="text-v2-text-text-base">
            {props.status.current} needs its image support ({size()}) to see pictures. Download it from Hugging Face to your
            Mac? The model reloads, and a reply in progress stops. Until then the image is sent as a file it cannot see.
          </span>
          <Show when={error()}>
            <span class="text-v2-text-feedback-danger-base">{error()}</span>
          </Show>
          <div class="flex flex-wrap justify-end gap-2">
            <Button variant="ghost" size="large" onClick={() => dialog.close()}>
              Not now
            </Button>
            <Button variant="ghost" size="large" onClick={models}>
              Other models
            </Button>
            <Button variant="contrast" size="large" disabled={busy()} onClick={() => void install()}>
              Download {size()}
            </Button>
          </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}
