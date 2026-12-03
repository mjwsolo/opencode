import { RGBA, TextAttributes } from "@opentui/core"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import os from "os"
import { useTheme } from "../context/theme"
import { useTuiApp } from "../context/runtime"
import { useLocal } from "../context/local"
import { backgroundDownload, controlUrl, downloadProgress, lastStatus, modelName, pendingHomeDirectory } from "../util/localcode"
import { useLocation } from "../context/location"
import { useData } from "../context/data"
import { truncateFilePath } from "../ui/file-path"

const blue = RGBA.fromHex("#5B86FF")

// The mascot: a little house with eyes, arms and legs. The eyes are the gaps in ▛ and ▜; a wink
// fills the right one in.
const open = ["  ▗▟█▙▖  ", " ▐▛███▜▌ ", "▝▐█████▌▘", "  ▘▘ ▝▝  "]
const wink = ["  ▗▟█▙▖  ", " ▐▛████▌ ", "▝▐█████▌▘", "  ▘▘ ▝▝  "]

function Mascot() {
  const [rows, setRows] = createSignal(open)
  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const winkOnce = (after: number) => {
      timer = setTimeout(() => {
        setRows(wink)
        timer = setTimeout(() => {
          setRows(open)
          winkOnce(6000 + Math.random() * 4000)
        }, 450)
      }, after)
    }
    winkOnce(500)
    onCleanup(() => clearTimeout(timer))
  })
  return (
    <box flexShrink={0}>
      <For each={rows()}>
        {(row) => (
          <text fg={blue} selectable={false} wrapMode="none">
            {row}
          </text>
        )}
      </For>
    </box>
  )
}

function shortPath(dir: string) {
  const home = os.homedir()
  return dir === home || dir.startsWith(home + "/") ? "~" + dir.slice(home.length) : dir
}

// Home header: the mascot on the left, then name and version, the model, and the folder.
export function Logo() {
  const theme = useTheme()
  const app = useTuiApp()
  const local = useLocal()
  const dimensions = useTerminalDimensions()
  const location = useLocation()
  const data = useData()
  // The folder new chats start in: a /cd in progress, else the chosen location, else where localcode was started.
  const folder = () =>
    pendingHomeDirectory() ?? location.ref?.directory ?? data.location.default().directory ?? process.cwd()
  // Like the prompt's own label, keep the last name while a new folder's model catalog loads.
  const model = createMemo<string>((previous) => {
    if (!controlUrl()) return local.model.catalogReady ? modelName(local.model.parsed().model) : previous
    const st = lastStatus()
    if (st?.state === "loading" || st?.state === "downloading") return `Loading ${st.model ?? "model"}…`
    // A first download: say how far along it is, not that nothing is loaded.
    const dl = backgroundDownload(st)
    if (!st?.current && dl) return `Downloading ${dl.model} ${downloadProgress(dl)}`
    if (!st?.current) return "No model loaded · /models"
    return local.model.catalogReady ? modelName(local.model.parsed().model) : previous
  }, "")
  const version = () => (app.version ? `v${app.version.replace(/^v/, "")}` : "")

  // Room for the three lines: the window minus the home padding, and the mascot and its gap when shown.
  const wide = () => dimensions().width >= 44 && dimensions().height >= 14
  const textWidth = () => dimensions().width - (dimensions().width < 44 ? 2 : 4) - (wide() ? 12 : 0)

  const text = () => (
    <box flexShrink={1} minWidth={0}>
      <text selectable={false} wrapMode="none">
        <span style={{ fg: blue, attributes: TextAttributes.BOLD }}>localcode</span>
        <span style={{ fg: theme.text.muted }}> {version()}</span>
      </text>
      <text fg={theme.text.muted} wrapMode="none" truncate>
        {model()}
      </text>
      <text fg={theme.text.muted} wrapMode="none" truncate>
        {truncateFilePath(shortPath(folder()), Math.max(8, textWidth()))}
      </text>
    </box>
  )

  return (
    <Show when={wide()} fallback={text()}>
      <box flexDirection="row" gap={3} alignItems="flex-start">
        <Mascot />
        {text()}
      </box>
    </Show>
  )
}
