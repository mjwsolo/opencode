import { createContext, createSignal, onCleanup, useContext, type ParentProps, Show } from "solid-js"
import { createStore } from "solid-js/store"
import { useTheme } from "../context/theme"
import { useRenderer, useTerminalDimensions } from "@opentui/solid"
import { TextAttributes } from "@opentui/core"
import { errorMessage } from "../util/error"
export type ToastOptions = {
  title?: string
  message: string
  variant: "info" | "success" | "warning" | "error"
  duration: number
  action?: {
    label: string
    run: () => void
  }
}
const marks = { info: "•", success: "✓", warning: "!", error: "✕" } as const

type ToastInput = Omit<ToastOptions, "duration"> & { duration?: number }

function ToastSurface(props: {
  toast: ToastOptions
  pending?: number
  onHover?: (hovered: boolean) => void
  onActivate: () => void
  top?: number
}) {
  const theme = useTheme()
  const dimensions = useTerminalDimensions()
  const renderer = useRenderer()
  const [hovered, setHovered] = createSignal(false)
  const hover = (value: boolean) => {
    setHovered(value)
    props.onHover?.(value)
  }
  const affordance = () => (
    <text
      flexShrink={0}
      marginLeft={2}
      wrapMode="none"
      attributes={hovered() && props.toast.action ? TextAttributes.BOLD : undefined}
      fg={hovered() ? theme.text.action.primary.base : theme.text.muted}
    >
      {`› ${props.toast.action?.label}`}
    </text>
  )
  // One quiet line: a small coloured mark says what kind it is, a click dismisses it.
  const mark = () => <text flexShrink={0} marginRight={1} fg={theme.text.feedback[props.toast.variant].base}>{marks[props.toast.variant]}</text>

  return (
    <box
      id="notification-toast"
      position="absolute"
      // Above dialog overlays (3000): a failure reported while a dialog is open must stay visible.
      zIndex={4000}
      top={props.top ?? 1}
      right={2}
      maxWidth={Math.min(60, dimensions().width - 6)}
      justifyContent="center"
      alignItems="flex-start"
      backgroundColor={theme.background.raised.high}
      renderAfter={function () {
        // The host terminal draws its cursor above TUI cells, regardless of paint order.
        const cursor = renderer.getCursorState()
        const x = cursor.x - 1
        const y = cursor.y - 1
        if (!cursor.visible || x < this.x || x >= this.x + this.width || y < this.y || y >= this.y + this.height) return
        renderer.setCursorPosition(cursor.x, cursor.y, false)
      }}
      onMouseOver={() => hover(true)}
      onMouseOut={() => hover(false)}
      onMouseUp={() => {
        if (renderer.getSelection()?.getSelectedText()) return
        props.onActivate()
      }}
    >
      <box
        width="100%"
        paddingLeft={1}
        paddingRight={1}
      >
        <Show
          when={props.toast.title}
          fallback={
            <box flexDirection="row" width="100%">
              {mark()}
              <text fg={theme.text.base} wrapMode="word" flexGrow={1}>
                {props.toast.message}
              </text>
              <Show when={props.toast.action}>{affordance()}</Show>
            </box>
          }
        >
          <box flexDirection="row" width="100%">
            {mark()}
            <text attributes={TextAttributes.BOLD} fg={theme.text.base}>
              {props.toast.title}
            </text>
            <box flexGrow={1} />
            <Show when={props.toast.action}>{affordance()}</Show>
          </box>
          <text fg={theme.text.muted} wrapMode="word" width="100%" paddingLeft={2}>
            {props.toast.message}
          </text>
        </Show>
        <Show when={props.pending}>
          <text fg={theme.text.muted} paddingLeft={2}>
            +{props.pending} more
          </text>
        </Show>
      </box>
    </box>
  )
}

// localcode: `top` moves the toast below whatever the screen draws in its first rows (the home header).
export function Toast(props: { top?: number }) {
  const toast = useToast()

  return (
    <Show when={toast.currentToast}>
      {(current) => (
        <ToastSurface
          toast={current()}
          pending={toast.pending}
          onHover={(hovered) => (hovered ? toast.pause() : toast.resume())}
          onActivate={toast.activate}
          top={props.top}
        />
      )}
    </Show>
  )
}

function init() {
  const [store, setStore] = createStore({
    currentToast: null as ToastOptions | null,
    queue: [] as ToastOptions[],
  })

  let timeoutHandle: NodeJS.Timeout | null = null
  let startedAt = 0
  let remaining = 0
  let paused = false

  const clear = () => {
    if (!timeoutHandle) return
    clearTimeout(timeoutHandle)
    timeoutHandle = null
  }

  const start = (duration: number) => {
    clear()
    remaining = duration
    startedAt = Date.now()
    timeoutHandle = setTimeout(() => dismiss(), duration).unref()
  }

  const dismiss = () => {
    clear()
    const next = store.queue[0]
    setStore("queue", (queue) => queue.slice(1))
    setStore("currentToast", next ?? null)
    if (!next) {
      paused = false
      return
    }
    remaining = next.duration
    if (!paused) start(next.duration)
  }

  const toast = {
    show(options: ToastInput) {
      const toastOptions = { ...options, duration: options.duration ?? 5000 }
      if (store.currentToast && (paused || store.queue.length > 0)) {
        setStore("queue", (queue) => [...queue, toastOptions])
        return
      }
      setStore("currentToast", toastOptions)
      start(toastOptions.duration)
    },
    error: (err: unknown) => {
      toast.show({ variant: "error", message: errorMessage(err) })
    },
    pause() {
      if (!store.currentToast || paused) return
      paused = true
      remaining = Math.max(0, remaining - (Date.now() - startedAt))
      clear()
    },
    resume() {
      if (!store.currentToast || !paused) return
      paused = false
      start(remaining)
    },
    dismiss,
    activate() {
      const action = store.currentToast?.action
      dismiss()
      action?.run()
    },
    get currentToast(): ToastOptions | null {
      return store.currentToast
    },
    get pending() {
      return store.queue.length
    },
  }
  onCleanup(clear)
  return toast
}

export type ToastContext = ReturnType<typeof init>

const ctx = createContext<ToastContext>()

export function ToastProvider(props: ParentProps) {
  const value = init()
  return <ctx.Provider value={value}>{props.children}</ctx.Provider>
}

export function useToast() {
  const value = useContext(ctx)
  if (!value) {
    throw new Error("useToast must be used within a ToastProvider")
  }
  return value
}
