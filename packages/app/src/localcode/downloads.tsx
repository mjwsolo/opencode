// The top of the phone's model sheet: every download started on this Mac that has not finished, running or paused.
// A download survives a restart of LocalCode on the Mac (it resumes by itself), so it is listed here until it is done
// or removed, and a model the owner downloaded is never "missing".
import { Button } from "@opencode/ui/button"
import { For, Show } from "solid-js"
import { friendlyError } from "./errors"
import { downloadLine, type PendingDownload } from "./picker"

export function DownloadsList(props: {
  downloads: readonly PendingDownload[]
  onStop: (d: PendingDownload) => void
  onResume: (d: PendingDownload) => void
  onRemove: (d: PendingDownload) => void
}) {
  return (
    <Show when={props.downloads.length}>
      <div data-slot="localcode-downloads" class="flex flex-col gap-2">
        <span class="px-1 text-[13px] font-semibold text-v2-text-text-base">Downloading</span>
        <For each={props.downloads}>
          {(d) => (
            <div
              data-slot="localcode-download"
              data-state={d.running ? "running" : "paused"}
              class="flex flex-col gap-1 rounded-[8px] bg-v2-background-bg-layer-02 px-3 py-2"
            >
              <div class="flex items-center gap-3">
                <span class="flex min-w-0 flex-1 flex-col">
                  <span class="truncate text-v2-text-text-base">{d.display_name}</span>
                  <span data-slot="localcode-download-line" class="text-[13px] text-v2-text-text-muted">
                    {downloadLine(d)}
                  </span>
                </span>
                <Show
                  when={d.running}
                  fallback={
                    <span class="flex shrink-0 gap-2">
                      <Button variant="ghost" size="small" data-action="localcode-download-remove" onClick={() => props.onRemove(d)}>
                        Remove
                      </Button>
                      <Button variant="contrast" size="small" data-action="localcode-download-resume" onClick={() => props.onResume(d)}>
                        Resume
                      </Button>
                    </span>
                  }
                >
                  <Button variant="ghost" size="small" data-action="localcode-download-stop" onClick={() => props.onStop(d)}>
                    Stop
                  </Button>
                </Show>
              </div>
              <Show when={!d.running && !d.offline && d.detail}>
                <span data-slot="localcode-download-error" class="text-[13px] text-v2-text-feedback-danger-base">
                  {friendlyError(d.detail!)}
                </span>
              </Show>
            </div>
          )}
        </For>
      </div>
    </Show>
  )
}
