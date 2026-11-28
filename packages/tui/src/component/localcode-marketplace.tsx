/**
 * Marketplace: a short catalog of MCP servers that work well with local models (the supervisor
 * serves it from LocalCode's catalog). Installing asks first and shows the download size; the
 * server's package is fetched the first time it starts. Nothing is downloaded from this dialog.
 */
import { createResource, Show } from "solid-js"
import { DialogSelect } from "../ui/dialog-select"
import { DialogConfirm } from "../ui/dialog-confirm"
import { DialogPrompt } from "../ui/dialog-prompt"
import { DialogAlert } from "../ui/dialog-alert"
import { useDialog } from "../ui/dialog"
import { useToast } from "../ui/toast"
import { getJSON, postJSON } from "../util/localcode"

export type MarketEntry = {
  id: string
  name: string
  description: string
  size_mb: number
  runtime: "node" | "python"
  runtime_ok: boolean
  needs: string[]
  installed: boolean
  tools?: number
}

const RUNTIME_NAME = { node: "Node", python: "uv" } as const

/** Right-hand state for a row: installed, a missing runtime, or the download size. */
export function marketState(e: Pick<MarketEntry, "installed" | "runtime_ok" | "runtime" | "size_mb" | "tools">) {
  if (e.installed) return "Installed"
  if (!e.runtime_ok) return `needs ${RUNTIME_NAME[e.runtime] ?? e.runtime}`
  const size = e.size_mb >= 1 ? `${Math.round(e.size_mb)} MB` : "<1 MB"
  // The tool count is what the model re-reads on every request; past ~15, small models choose worse.
  return e.tools ? `${size} · ${e.tools} tools` : size
}

export function DialogMarketplace() {
  const dialog = useDialog()
  const toast = useToast()
  const [data, { refetch }] = createResource(() => getJSON<{ entries: MarketEntry[] }>("/marketplace"))

  async function install(e: MarketEntry, values: Record<string, string> = {}) {
    try {
      const res = await postJSON<{ ok?: boolean; error?: string }>("/marketplace/install", { id: e.id, values })
      if (res.error) throw new Error(res.error)
      dialog.clear()
      toast.show({ variant: "success", title: e.name, message: "Added. Starts in your next session.", duration: 6000 })
    } catch (err) {
      dialog.replace(() => <DialogAlert title={e.name} message={err instanceof Error ? err.message : String(err)} />)
    }
  }

  function confirm(e: MarketEntry, values: Record<string, string> = {}) {
    dialog.replace(() => (
      <DialogConfirm
        title={`Add ${e.name}?`}
        message={`Downloads ${marketState({ ...e, installed: false, runtime_ok: true, tools: undefined })} the first time it starts. Adds ${e.tools ?? "its"} tools to every request.`}
        label={{ confirm: "Add" }}
        onConfirm={() => void install(e, values)}
        onCancel={() => dialog.replace(() => <DialogMarketplace />)}
      />
    ))
  }

  function choose(e: MarketEntry) {
    if (e.installed) {
      toast.show({ variant: "info", title: e.name, message: "Already added. Manage it in /mcps.", duration: 4000 })
      return
    }
    if (!e.runtime_ok) {
      const how = e.runtime === "node" ? "Install Node from nodejs.org, then restart LocalCode." : "Install uv (docs.astral.sh/uv), then restart LocalCode."
      dialog.replace(() => <DialogAlert title={`${e.name} needs ${RUNTIME_NAME[e.runtime] ?? e.runtime}`} message={how} />)
      return
    }
    if (e.needs.includes("folder")) {
      dialog.replace(() => (
        <DialogPrompt title={`${e.name}: which folder?`} placeholder="/path/to/folder" onConfirm={(v) => v.trim() && confirm(e, { folder: v.trim() })} />
      ))
      return
    }
    confirm(e)
  }

  return (
    <Show when={!data.error} fallback={<DialogAlert title="Marketplace" message={String(data.error)} />}>
      <DialogSelect
        title="Marketplace"
        searchInTitle
        titlePlaceholder="Search connectors"
        options={(data()?.entries ?? []).map((e) => ({
          value: e.id,
          title: e.name,
          description: e.description,
          footer: <>{marketState(e)}</>,
          onSelect: () => choose(e),
        }))}
        onSelect={(o) => {
          const e = data()?.entries.find((x) => x.id === o.value)
          if (e) choose(e)
        }}
      />
    </Show>
  )
}
