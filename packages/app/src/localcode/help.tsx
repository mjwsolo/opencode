// /help on the phone. The Mac's help lists its keys; a phone has none, so this lists what each / command does here,
// and the few that work only at the Mac itself.
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { For, Show } from "solid-js"

export function DialogHelp(props: {
  commands: readonly { slash: string; title: string; description?: string }[]
  macOnly: readonly string[]
}) {
  const sorted = () => [...props.commands].sort((a, b) => a.slash.localeCompare(b.slash))
  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitleGroup title="Help" description="Type / in the message box for these. @ adds a file, skill or chat." />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-help" class="flex flex-col px-4 pb-4 text-[14px] leading-5">
          <For each={sorted()}>
            {(item) => (
              <div class="flex flex-col gap-0.5 border-b border-v2-border-border-muted px-1 py-2">
                <span class="text-v2-text-text-base">
                  /{item.slash} <span class="text-v2-text-text-muted">{item.title}</span>
                </span>
                <Show when={item.description}>
                  <span class="text-[13px] text-v2-text-text-muted">{item.description}</span>
                </Show>
              </div>
            )}
          </For>
          <Show when={props.macOnly.length}>
            <span class="px-1 pt-3 text-[13px] text-v2-text-text-muted">
              Only on the Mac: {props.macOnly.join(", ")}, and voice (hold space).
            </span>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
