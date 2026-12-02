import { RGBA, TextAttributes } from "@opentui/core"
import { For, Show, createSignal, onCleanup, onMount } from "solid-js"
import { useTerminalDimensions } from "@opentui/solid"
import { useTheme } from "../context/theme"
import { slogan } from "../logo"
import { mascotBlink, mascotColors, mascotFps, mascotIntro } from "../mascot"

const colors = Object.fromEntries(
  Object.entries(mascotColors).map(([key, hex]) => [key, RGBA.fromHex(hex)]),
) as Record<keyof typeof mascotColors, RGBA>

type Cell = { char: string; fg?: RGBA; bg?: RGBA }

// Two pixel rows per terminal row: the upper half block takes the top pixel as its colour and the
// bottom pixel as its background, so the mascot keeps square pixels.
function cells(rows: string[]): Cell[][] {
  const out: Cell[][] = []
  for (let y = 0; y < rows.length; y += 2) {
    const top = rows[y]
    const bottom = rows[y + 1] ?? ".".repeat(top.length)
    const line: Cell[] = []
    for (let x = 0; x < top.length; x++) {
      const t = colors[top[x] as keyof typeof colors]
      const b = colors[bottom[x] as keyof typeof colors]
      if (t && b) line.push({ char: "▀", fg: t, bg: b })
      else if (t) line.push({ char: "▀", fg: t })
      else if (b) line.push({ char: "▄", fg: b })
      else line.push({ char: " " })
    }
    out.push(line)
  }
  return out
}

const intro = mascotIntro.flatMap(([rows, hold]) => Array.from({ length: hold }, () => cells(rows)))
const rest = intro[intro.length - 1]
const blink = cells(mascotBlink)

// The mascot from the videos: it hops and waves once when localcode opens, then stands and
// blinks now and then.
function Mascot() {
  const [frame, setFrame] = createSignal(intro[0])
  onMount(() => {
    let i = 0
    let timer: ReturnType<typeof setTimeout> | undefined
    const idle = () => {
      timer = setTimeout(() => {
        setFrame(blink)
        timer = setTimeout(() => {
          setFrame(rest)
          idle()
        }, 140)
      }, 4500 + Math.random() * 3000)
    }
    const play = () => {
      i++
      if (i < intro.length) {
        setFrame(intro[i])
        timer = setTimeout(play, 1000 / mascotFps)
        return
      }
      setFrame(rest)
      idle()
    }
    timer = setTimeout(play, 1000 / mascotFps)
    onCleanup(() => clearTimeout(timer))
  })
  return (
    <box>
      <For each={frame()}>
        {(line) => (
          <text selectable={false}>
            <For each={line}>{(cell) => <span style={{ fg: cell.fg, bg: cell.bg }}>{cell.char}</span>}</For>
          </text>
        )}
      </For>
    </box>
  )
}

export function Logo() {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()

  return (
    <Show when={dimensions().height >= 12}>
      <Show
        when={dimensions().height >= 22 && dimensions().width >= 54}
        fallback={
          <box alignItems="center">
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} selectable={false}>
              localcode
            </text>
            <text fg={theme.text.muted}>{slogan}</text>
          </box>
        }
      >
        <box flexDirection="row" alignItems="center" gap={3}>
          <Mascot />
          <box>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD} selectable={false}>
              localcode
            </text>
            <text fg={theme.text.muted}>{slogan}</text>
          </box>
        </box>
      </Show>
    </Show>
  )
}
