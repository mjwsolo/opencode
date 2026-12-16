// /plugins on the phone, as on the Mac: LocalCode's plugins (Computer use today), behind the same Experimental
// features switch. Install, on or off and permissions work as in Settings; this is the shortcut to them.
import { Switch } from "@opencode/ui/switch"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createResource, createSignal, Show } from "solid-js"
import { SettingsRow } from "@/settings/row"
import { getSettings, setSettings } from "./sheet"
import { ComputerUse } from "./settings-rows"
import { friendlyError } from "./errors"

export function DialogPlugins() {
  const [settings, { mutate }] = createResource(() => getSettings().catch(() => undefined))
  const [error, setError] = createSignal("")
  const experimental = () => settings()?.experimental === true
  async function turn(on: boolean) {
    setError("")
    try {
      mutate(await setSettings({ experimental: on }))
    } catch (e) {
      setError(friendlyError(e instanceof Error ? e.message : String(e)))
    }
  }
  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitleGroup title="Plugins" description="Extra abilities for LocalCode on your Mac." />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-plugins" class="flex flex-col gap-2 px-4 pb-4 text-[14px] leading-5">
          <Show when={settings.loading}>
            <span class="text-v2-text-text-muted">Loading…</span>
          </Show>
          <Show when={settings() && !experimental()}>
            <SettingsRow
              title="Experimental features"
              description="Plugins such as Computer use are experimental. Turn this on to use them. Same switch as on the Mac."
            >
              <Switch checked={false} onChange={(on) => void turn(on)} />
            </SettingsRow>
          </Show>
          <Show when={experimental()}>
            <ComputerUse onError={setError} />
          </Show>
          <Show when={error()}>
            <span class="text-v2-text-text-critical">{error()}</span>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
