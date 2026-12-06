// /project-context on the phone, as on the Mac: edit LOCALCODE.md, the instructions the agent reads in this project.
// Saving refuses when the file changed on the Mac since it was opened, so nothing written there is overwritten.
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, Show } from "solid-js"
import { load } from "./load"

type Api = {
  readonly read: (directory: string) => Promise<string | undefined>
  readonly write: (directory: string, content: string) => Promise<unknown>
}

export function DialogProjectContext(props: { directory: string; api: Api }) {
  const dialog = useDialog()
  const [text, setText] = createSignal<string>()
  const [error, setError] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const [original] = load(() =>
    props.api.read(props.directory).then((content) => {
      setText(content ?? "")
      return { content }
    }),
  )
  const save = async () => {
    const opened = original()
    if (!opened) return
    setBusy(true)
    setError("")
    try {
      const current = await props.api.read(props.directory)
      if (current !== opened.content)
        throw new Error("LOCALCODE.md changed on the Mac since you opened it. Close and reopen /project-context to see it.")
      await props.api.write(props.directory, text() ?? "")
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
        <DialogTitleGroup title="Project context" description="LOCALCODE.md: instructions the agent reads in this project" />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-project-context" class="flex flex-col gap-3 px-4 pb-4 text-[14px] leading-5">
          <Show when={!original.loading} fallback={<span class="text-v2-text-text-muted">Loading…</span>}>
            <Show when={!original.error} fallback={<span class="text-v2-text-feedback-danger-base">{original.error}</span>}>
              <textarea
                data-slot="localcode-project-context-text"
                class="min-h-[45dvh] w-full rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-base p-2 font-mono text-[16px] text-v2-text-text-base"
                placeholder="How to build and test, conventions, things the agent should know"
                value={text() ?? ""}
                onInput={(event) => setText(event.currentTarget.value)}
              />
              <Show when={error()}>
                <span class="text-v2-text-feedback-danger-base">{error()}</span>
              </Show>
              <div class="flex justify-end gap-2">
                <Button variant="ghost" size="large" onClick={() => dialog.close()}>
                  Cancel
                </Button>
                <Button variant="contrast" size="large" disabled={busy()} onClick={() => void save()}>
                  Save
                </Button>
              </div>
            </Show>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}

/** LOCALCODE.md through the server's file API: undefined when the project has none yet. */
export function projectContextApi(api: {
  file: { read: (input: { path: string; location: { directory: string } }) => Promise<unknown> }
  experimental: {
    file: { write: (input: { path: string; location: { directory: string }; payload: Uint8Array }) => Promise<unknown> }
  }
}): Api {
  return {
    read: (directory) =>
      api.file.read({ path: "LOCALCODE.md", location: { directory } }).then(
        (bytes) => new TextDecoder().decode(bytes as Uint8Array),
        (error) => {
          if (/404|not.?found|ENOENT/i.test(String((error as { status?: number })?.status ?? error))) return undefined
          throw error
        },
      ),
    write: (directory, content) =>
      api.experimental.file.write({ path: "LOCALCODE.md", location: { directory }, payload: new TextEncoder().encode(content) }),
  }
}
