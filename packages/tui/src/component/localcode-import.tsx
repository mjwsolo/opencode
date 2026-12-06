/**
 * Import in /mcps or /skills: bring MCP servers (from /mcps) or skills (from /skills) over from Claude Code, Codex
 * and Cursor, one kind per screen. The supervisor reads
 * those user-level files only now, because the user asked (GET /import/detect). Nothing is checked by
 * default; imported servers are switched on and connect straight away. Secret values never reach this process, only
 * names.
 */
import { createSignal, For, Show } from "solid-js"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import type { BoxRenderable, ScrollBoxRenderable } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { useConfig } from "../config"
import { getScrollAcceleration } from "../util/scroll"
import { finishStepBack } from "../util/step-back"
import { useTheme } from "../context/theme"
import { Keymap } from "../context/keymap"
import { useToast } from "../ui/toast"
import { getJSON, postJSON } from "../util/localcode"
import { groupImportItems, importSummary, type ImportItem } from "./localcode-import-model"

// Each agent's brand colour for its heading.
const BRAND: Record<string, string> = { claude: "#D97757", codex: "#10A37F", cursor: "#9A9A9A" }

type Detect = { items: ImportItem[]; notes: string[] }
type Applied = { servers: string[]; skills: string[]; backup: string | null }

// No kind (the /import command): MCP servers and skills together.
export function DialogImport(props: { kind?: "mcp" | "skill" }) {
  const servers = props.kind !== "skill"
  const dialog = useDialog()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const [items, setItems] = createSignal<ImportItem[]>()
  const [, setNotes] = createSignal<string[]>([])
  const [error, setError] = createSignal<string>()
  const [cursor, setCursor] = createSignal(0)
  const [checked, setChecked] = createSignal<ReadonlySet<string>>(new Set())
  const [confirming, setConfirming] = createSignal(false)
  const [busy, setBusy] = createSignal(false)

  getJSON<Detect>("/import/detect")
    .then((d) => {
      setItems(d.items.filter((i) => !props.kind || i.kind === props.kind))
      setNotes(d.notes)
    })
    .catch((e) => setError(e instanceof Error ? e.message : String(e)))

  const flat = () => groupImportItems(items() ?? []).flatMap((g) => g.items)
  const chosen = () => flat().filter((i) => checked().has(i.id))
  // The list scrolls inside the dialog (wheel included) and follows the highlighted row, so a long list never runs
  // off the screen.
  const dimensions = useTerminalDimensions()
  const config = useConfig().data
  // Dialogs sit a third of the way down the screen: the list gets about half the height, like other lists.
  const listHeight = () => Math.max(6, Math.floor(dimensions().height / 2) - 4)
  let scroll: ScrollBoxRenderable | undefined
  const rowRefs: BoxRenderable[] = []
  const reveal = () => {
    const target = rowRefs[cursor()]
    if (!scroll || !target) return
    const y = target.y - scroll.y
    // The first row of an agent's group brings its heading (the line above) into view with it.
    const list = flat()
    const top = cursor() === 0 ? -scroll.scrollTop : list[cursor() - 1]?.source !== list[cursor()]?.source ? y - 1 : y
    if (y + target.height > scroll.height) scroll.scrollBy(y + target.height - scroll.height)
    else if (top < 0) scroll.scrollBy(top)
  }
  const move = (d: number) => {
    const n = flat().length
    if (n) setCursor((c) => (c + d + n) % n)
    queueMicrotask(reveal)
  }
  const toggle = () => {
    const it = flat()[cursor()]
    if (!it || it.status === "exists") return
    setChecked((prev) => {
      const next = new Set(prev)
      if (!next.delete(it.id)) next.add(it.id)
      return next
    })
  }
  const apply = async () => {
    if (busy()) return
    setBusy(true)
    try {
      const res = await postJSON<Applied>("/import/apply", { items: chosen().map((i) => i.id) })
      finishStepBack()
      dialog.clear()
      // One message: what was added and what happens next (the settings backup is made, but needs no announcement).
      toast.show({
        variant: "success",
        message: res.servers.length
          ? `Imported ${res.servers.join(", ")}. Connecting now; see /mcps.`
          : res.skills.length
            ? `Imported ${res.skills.join(", ")}. Type @ and its name to use one.`
            : "Nothing new to add",
        duration: 6000,
      })
    } catch (e) {
      setBusy(false)
      setConfirming(false)
      toast.show({ variant: "error", title: "Import failed", message: e instanceof Error ? e.message : String(e) })
    }
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "up", title: "Previous", group: "Dialog", run: () => move(-1) },
      { bind: "down", title: "Next", group: "Dialog", run: () => move(1) },
      { bind: "space", title: "Select", group: "Dialog", run: () => !confirming() && toggle() },
      // Enter selects the highlighted row, like a click; the import itself is a separate, explicit step.
      {
        bind: "return",
        title: "Select",
        group: "Dialog",
        run: () => (confirming() ? void apply() : toggle()),
      },
      { bind: "i", title: "Import", group: "Dialog", run: () => (confirming() ? void apply() : next()) },
      // Esc cancels at every step (the dialog's own escape closes it); going back is left/backspace.
      { bind: "left", title: "Back", group: "Dialog", run: () => setConfirming(false) },
    ],
  }))

  const next = () => {
    if (chosen().length) setConfirming(true)
    else toast.show({ variant: "info", message: "Pick what to import first: click it, or press enter", duration: 3000 })
  }

  const row = (it: ImportItem) => {
    const idx = flat().findIndex((x) => x.id === it.id)
    const focused = () => idx === cursor()
    // A filled dot: picked (or already in LocalCode); a hollow one: not picked.
    const dot = () => (it.status === "exists" || checked().has(it.id) ? "●" : "○")
    const dotColor = () =>
      it.status !== "exists" && checked().has(it.id) ? theme.text.feedback.success.base : theme.text.muted
    return (
      <box
        ref={(r: BoxRenderable) => (rowRefs[idx] = r)}
        onMouseUp={() => {
          if (confirming()) return
          setCursor(idx)
          toggle()
        }}
      >
        <text fg={focused() ? theme.text.base : theme.text.muted} wrapMode={focused() ? "word" : "none"}>
          {focused() ? "> " : "  "}
          <span style={{ fg: dotColor() }}>{dot()}</span> {it.name}
          {it.status === "clash" ? ` (name taken, will be ${it.suggestion})` : it.status === "exists" ? " (already added)" : ""}
        </text>
        <Show when={focused() && (it.env_names?.length || it.header_names?.length)}>
          <box paddingLeft={6}>
            <text fg={theme.text.muted} wrapMode="word">
              {it.env_names?.length
                ? `environment: ${it.env_names.join(", ")} (values stay hidden)`
                : `headers: ${it.header_names!.join(", ")} (values stay hidden)`}
            </text>
          </box>
        </Show>
      </box>
    )
  }

  return (
    <DialogLayout
      header={<DialogHeader title={confirming() ? "Import these?" : props.kind === "mcp" ? "Import MCP servers" : props.kind === "skill" ? "Import skills" : "Import MCP servers and skills"} />}
      footer={{
        actions: {
          primary: confirming()
            ? [{ title: "import", key: "enter", onTrigger: () => void apply() }]
            : [{ title: `import ${chosen().length || ""}`.trim(), key: "i", onTrigger: next }],
          secondary: confirming() ? [{ title: "back", key: "←", onTrigger: () => setConfirming(false) }] : [{ title: "select", key: "enter", onTrigger: toggle }],
        },
      }}
      legacyFooter={
        <text fg={theme.text.muted}>
          {confirming()
            ? "enter import · ← back"
            : `enter or click select · i import${chosen().length ? ` ${chosen().length}` : ""}`}
        </text>
      }
    >
      <Show when={!error()} fallback={<text fg={theme.text.muted}>Could not read the import list: {error()}</text>}>
        <Show when={items()} fallback={<text fg={theme.text.muted}>Searching…</text>}>
          <Show
            when={!confirming()}
            fallback={
              <box>
                <For each={importSummary(chosen())}>{(l) => <text fg={theme.text.base}>{l}</text>}</For>
                <Show when={servers}>
                  <text fg={theme.text.muted} wrapMode="word">
                    They connect as soon as they are imported. Switch one off in /mcps.
                  </text>
                </Show>
              </box>
            }
          >
            <Show when={flat().length} fallback={
                <text fg={theme.text.muted}>
                  No {props.kind === "mcp" ? "MCP servers" : props.kind === "skill" ? "skills" : "MCP servers or skills"} found in Claude Code, Codex or Cursor.
                </text>
              }>
              <scrollbox
                ref={(r: ScrollBoxRenderable) => (scroll = r)}
                // An explicit height: the smaller of what fits on screen and what the rows need (a heading per agent,
                // two lines per item, one more for the highlighted item's environment line).
                height={Math.min(listHeight(), groupImportItems(items()!).length + flat().length + 1)}
                scrollAcceleration={getScrollAcceleration(config)}
                scrollbarOptions={{ visible: false }}
              >
                <For each={groupImportItems(items()!)}>
                  {(g) => (
                    <box>
                      <text fg={BRAND[g.source] ?? theme.text.base}>{g.label}</text>
                      <For each={g.items}>{(it) => row(it)}</For>
                    </box>
                  )}
                </For>
              </scrollbox>
              <Show when={servers}>
                <text fg={theme.text.muted} wrapMode="word">
                  Imported servers connect straight away. Switch one off in /mcps.
                </text>
              </Show>
            </Show>
          </Show>
        </Show>
      </Show>
    </DialogLayout>
  )
}
