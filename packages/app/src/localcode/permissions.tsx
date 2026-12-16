// /permissions on the phone, as on the Mac: Ask, or Auto accept routine project requests. The same settings file as
// the Mac's /permissions and Settings > Permissions, so both always agree. Sensitive actions still ask either way.
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, For, Show } from "solid-js"
import { friendlyError } from "./errors"
import { load } from "./load"
import { getSettings, setSettings, type PhoneSettings } from "./sheet"

const OPTIONS: { value: PhoneSettings["permissions"]; title: string; description: string }[] = [
  { value: "prompt", title: "Ask", description: "Review permission requests" },
  { value: "autoaccept", title: "Auto accept", description: "Routine project requests only" },
]

export function DialogPermissions() {
  const dialog = useDialog()
  const [settings] = load(() => getSettings())
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal("")
  const choose = async (value: PhoneSettings["permissions"]) => {
    if (saving()) return
    setSaving(true)
    setError("")
    try {
      await setSettings({ permissions: value })
      dialog.close()
    } catch (e) {
      setError(friendlyError(e instanceof Error ? e.message : String(e)))
    } finally {
      setSaving(false)
    }
  }
  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitleGroup title="Permissions" />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-permissions" class="flex flex-col px-4 pb-4 text-[14px] leading-5">
          <Show when={!settings.loading} fallback={<span class="text-v2-text-text-muted">Loading…</span>}>
            <For each={OPTIONS}>
              {(option) => (
                <button
                  type="button"
                  role="radio"
                  aria-checked={settings()?.permissions === option.value}
                  data-action="localcode-permissions"
                  disabled={saving() || !settings()}
                  class="flex items-center gap-2 border-b border-v2-border-border-muted px-1 py-3 text-start"
                  onClick={() => void choose(option.value)}
                >
                  <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span class="text-v2-text-text-base">{option.title}</span>
                    <span class="text-[13px] text-v2-text-text-muted">{option.description}</span>
                  </span>
                  <Show when={settings()?.permissions === option.value}>
                    <span class="shrink-0 text-[13px] text-v2-text-text-muted">Current</span>
                  </Show>
                </button>
              )}
            </For>
          </Show>
          <Show when={error() || settings.error}>
            <span class="pt-2 text-v2-text-feedback-danger-base">{error() || friendlyError(settings.error)}</span>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
