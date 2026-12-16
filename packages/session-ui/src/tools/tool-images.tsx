import { useDialog } from "@opencode/ui/context/dialog"
import { useI18n } from "@opencode/ui/context/i18n"
import { ImagePreview } from "@opencode/ui/image-preview"
import { createEffect, createSignal, Index, on, onCleanup, Show } from "solid-js"
import { useData } from "../context"
import { toolImageOmitted, type ToolImage } from "../message/current-tool-state"

/**
 * The images a call returned, such as a computer-use screenshot, as small thumbnails under the call so the user sees
 * what the model saw. A tap opens the full-size viewer.
 */
export function ToolImages(props: { images: readonly ToolImage[]; onLoad?: () => void }) {
  return (
    <div data-component="tool-images">
      <Index each={props.images}>{(image) => <ToolImageThumb image={image()} onLoad={props.onLoad} />}</Index>
    </div>
  )
}

function ToolImageThumb(props: { image: ToolImage; onLoad?: () => void }) {
  const data = useData()
  const dialog = useDialog()
  const i18n = useI18n()
  const [src, setSrc] = createSignal<string>()

  // `data:` URIs render as they are; a `media:` ref is read from the server, and so is an image whose bytes the
  // client's store dropped to save memory (read back by call). A plain signal, not a resource, so a loading thumbnail
  // never suspends the timeline around it.
  createEffect(
    on(
      () => [props.image.uri, props.image.callID, props.image.index, data.sessionID] as const,
      ([uri, callID, index, sessionID]) => {
        if (uri.startsWith("data:") && !toolImageOmitted(props.image)) return setSrc(uri)
        const mime = props.image.mime
        const peeked = uri.startsWith("media:") ? data.peekMedia?.(uri, mime) : undefined
        if (peeked) return setSrc(peeked)
        setSrc(undefined)
        const controller = new AbortController()
        onCleanup(() => controller.abort())
        const read = uri.startsWith("media:")
          ? data.readMedia?.(uri, mime, controller.signal)
          : sessionID
            ? data.readToolFile?.({ sessionID, callID, index })
            : undefined
        void Promise.resolve(read)
          .then((url) => {
            if (!controller.signal.aborted && url) setSrc(url)
          })
          .catch(() => undefined)
      },
    ),
  )
  const alt = () => i18n.t("ui.imagePreview.alt")

  return (
    <Show when={src()}>
      {(url) => (
        <button
          type="button"
          data-slot="tool-image"
          aria-haspopup="dialog"
          aria-label={alt()}
          onClick={(event) => {
            const origin = event.currentTarget.querySelector("img") ?? undefined
            dialog.show(() => <ImagePreview src={url()} alt={alt()} origin={origin} />)
          }}
        >
          <img src={url()} alt={alt()} loading="lazy" decoding="async" onLoad={() => props.onLoad?.()} />
        </button>
      )}
    </Show>
  )
}
