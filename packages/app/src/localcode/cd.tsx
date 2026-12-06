// /cd on the phone, as on the Mac: move this chat to another folder on the Mac (relative to the chat's folder, ~/...,
// or a full path). Before a chat starts, the folder is chosen with the location button under the message box.
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, Show } from "solid-js"

export function DialogCd(props: { directory: string; move?: (directory: string) => Promise<unknown> }) {
  const dialog = useDialog()
  const [value, setValue] = createSignal("")
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const submit = async () => {
    const directory = value().trim()
    if (!directory) return setError("Enter a folder")
    if (!props.move) return
    setBusy(true)
    setError("")
    try {
      await props.move(directory)
      dialog.close()
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitleGroup title="Change folder" description={`Now: ${props.directory}`} />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-cd" class="flex flex-col gap-3 px-4 pb-4 text-[14px] leading-5">
          <Show
            when={props.move}
            fallback={
              <span class="text-v2-text-text-muted">
                Choose the folder with the location button under the message box; /cd moves a chat once it has started.
              </span>
            }
          >
            <input
              data-slot="localcode-cd-input"
              class="rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-base px-2 py-2 text-[16px] text-v2-text-text-base"
              placeholder="../other-project, ~/code/app or /full/path"
              autocapitalize="off"
              autocorrect="off"
              spellcheck={false}
              value={value()}
              onInput={(event) => setValue(event.currentTarget.value)}
              onKeyDown={(event) => event.key === "Enter" && void submit()}
            />
            <Show when={error()}>
              <span class="text-v2-text-feedback-danger-base">{error()}</span>
            </Show>
            <div class="flex justify-end gap-2">
              <Button variant="ghost" size="large" onClick={() => dialog.close()}>
                Cancel
              </Button>
              <Button variant="contrast" size="large" disabled={busy()} onClick={() => void submit()}>
                Move chat
              </Button>
            </div>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
