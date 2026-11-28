import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { renderUnicodeCompact } from "uqr"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { remoteHost, remoteURL, type RemoteState } from "../remote"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { Link } from "../ui/link"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

// /remote: control this session from an iPhone over Tailscale. The QR code is a one-time link; scanning it only asks.
// The iPhone then shows six digits, and the owner types them here to allow it (d denies). A stray keypress or someone
// else's phone cannot approve anything. See cli services/remote-access.ts for the security model.
export function DialogRemote() {
  const dialog = useDialog()
  const toast = useToast()
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const host = remoteHost()
  const [attempt, setAttempt] = createSignal(0)
  const [live, setLive] = createSignal<RemoteState | undefined>(host?.state())
  const [typed, setTyped] = createSignal("")
  // The code only works while this dialog is open.
  onCleanup(() => host?.cancelPairing())

  dialog.setSize("large")
  dialog.setCentered(true)

  const [info] = createResource(attempt, async () => {
    if (!host) throw new Error("Remote control is only available when LocalCode runs its own server.")
    const state = await host.start()
    setLive(state)
    const first = state.addresses[0]
    if (!first || state.problem) return { link: undefined, minutes: 0 }
    const pairing = host.pair()
    return {
      link: `${remoteURL(first, state.port)}/auth/connect/${pairing.code}`,
      minutes: Math.round(pairing.expiresIn / 60),
    }
  })

  if (host) {
    const unsubscribe = host.onChange(() => {
      const next = host.state()
      const before = live()?.requests.length ?? 0
      setLive(next)
      if (next && next.requests.length > before)
        toast.show({ variant: "warning", message: `${next.requests.at(-1)!.name} asks to control LocalCode` })
    })
    onCleanup(unsubscribe)
  }

  const request = () => live()?.requests.at(-1)
  const digit = (value: string) => {
    const current = request()
    if (!host || !current) return
    const next = (typed() + value).slice(0, 6)
    setTyped(next)
    if (next.length < 6) return
    setTyped("")
    const result = host.approve(next)
    if (result === "approved") {
      toast.show({ variant: "success", message: `${current.name} can now control LocalCode` })
      // The code is spent; offer a fresh one for the next device.
      setAttempt((value) => value + 1)
    } else if (result === "denied") {
      toast.show({ variant: "error", message: "Wrong digits three times; the request was denied" })
      setAttempt((value) => value + 1)
    } else toast.show({ variant: "warning", message: "Those digits do not match the iPhone. Try again." })
  }
  const deny = () => {
    const current = request()
    if (!host || !current) return
    setTyped("")
    host.deny(current.id)
    toast.show({ variant: "info", message: `${current.name} was denied` })
    setAttempt((value) => value + 1)
  }
  const stop = () => {
    if (!host) return
    void host
      .stop()
      .then(() => {
        dialog.clear()
        toast.show({ variant: "info", message: "Remote control stopped" })
      })
      .catch(toast.error)
  }
  const revokeAll = () => {
    if (!host) return
    host.revoke()
    toast.show({ variant: "info", message: "All paired devices signed out" })
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      ...["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].map((key) => ({
        bind: key,
        title: `Digit ${key}`,
        group: "Dialog",
        run: () => digit(key),
      })),
      { bind: "backspace", title: "Delete digit", group: "Dialog", run: () => setTyped((value) => value.slice(0, -1)) },
      { bind: "d", title: "Deny device", group: "Dialog", run: deny },
      { bind: "n", title: "New code", group: "Dialog", run: () => setAttempt((value) => value + 1) },
      { bind: "r", title: "Sign out all devices", group: "Dialog", run: revokeAll },
      { bind: "s", title: "Stop sharing", group: "Dialog", run: stop },
    ],
  }))

  const horizontal = createMemo(() => dimensions().width >= 100)

  const setup = (problem: NonNullable<RemoteState["problem"]>) => (
    <box gap={1}>
      <text fg={theme.text.base} wrapMode="word">
        Remote control runs over Tailscale: encrypted end to end, and only your own devices can reach it.
      </text>
      <Show
        when={problem === "no-tailscale"}
        fallback={
          <text fg={theme.text.muted} wrapMode="word">
            Tailscale is running, but its command line tool was not found, so LocalCode cannot check which device is
            connecting. Install Tailscale from tailscale.com or Homebrew, then press n.
          </text>
        }
      >
        <text fg={theme.text.muted} wrapMode="word">
          1. Install Tailscale on this Mac (Mac App Store or tailscale.com) and sign in.
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          2. Install Tailscale on your iPhone (App Store) and sign in with the same account.
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          3. Press n here.
        </text>
      </Show>
    </box>
  )

  const content = () => {
    const value = info()
    const state = live()
    if (!value || !state) return
    if (state.problem) return setup(state.problem)
    const pendingRequest = request()
    return (
      <box flexDirection={horizontal() ? "row" : "column"} alignItems={horizontal() ? "flex-start" : "center"} gap={2}>
        <box width={horizontal() ? 46 : "100%"} flexShrink={0} gap={1}>
          <Show
            when={pendingRequest}
            fallback={
              <box gap={1}>
                <text fg={theme.text.base} wrapMode="word">
                  Point your iPhone camera at the code and tap the link. Then type the six digits the iPhone shows.
                </text>
                <text fg={theme.text.muted} wrapMode="word">
                  The code works once, for {value.minutes} minutes, and only from devices on your own Tailscale account.
                  In Safari, Share, then Add to Home Screen keeps LocalCode one tap away.
                </text>
                <Show when={value.link}>
                  {(link) => (
                    <Link href={link()} fg={theme.text.base}>
                      {link()}
                    </Link>
                  )}
                </Show>
              </box>
            }
          >
            {(current) => (
              <box gap={1}>
                <text fg={theme.text.feedback.warning.base} attributes={TextAttributes.BOLD} wrapMode="word">
                  {current().name} at {current().address} asks to control LocalCode
                </text>
                <text fg={theme.text.base} wrapMode="word">
                  To allow it, type the six digits shown on your iPhone. Only do this if you just scanned the code
                  yourself: it will be able to do anything LocalCode can. Press d to deny.
                </text>
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  {(typed() + "······").slice(0, 6).replace(/(.{3})/, "$1 ")}
                </text>
              </box>
            )}
          </Show>
          <box>
            <text fg={theme.text.muted}>Paired devices</text>
            <Show when={state.devices.length > 0} fallback={<text fg={theme.text.muted}>none yet</text>}>
              <For each={state.devices}>
                {(device) => (
                  <text fg={theme.text.base}>
                    {device.name} · last used {new Date(device.lastSeen).toLocaleDateString()}
                  </text>
                )}
              </For>
            </Show>
          </box>
          <text fg={theme.text.muted} wrapMode="word">
            Sharing ends when you press s or quit LocalCode. r signs out every paired device; unused ones expire after 30
            days.
          </text>
        </box>
        <Show when={!pendingRequest && value.link}>
          {(link) => (
            <box flexGrow={horizontal() ? 1 : 0} flexShrink={0} alignItems={horizontal() ? "flex-end" : "center"}>
              <text fg={theme.text.base}>{renderUnicodeCompact(link(), { border: 1 })}</text>
            </box>
          )}
        </Show>
      </box>
    )
  }

  return (
    <DialogLayout
      header={<DialogHeader title="Remote control" />}
      footer={{
        actions: {
          secondary: [
            { title: "stop", key: "s", onTrigger: stop },
            { title: "sign out devices", key: "r", onTrigger: revokeAll },
          ],
          primary: request()
            ? [{ title: "deny", key: "d", onTrigger: deny }]
            : [{ title: "new code", key: "n", onTrigger: () => setAttempt((value) => value + 1) }],
        },
      }}
    >
      <Show
        when={!info.error}
        fallback={
          <box>
            <text fg={theme.text.feedback.error.base} attributes={TextAttributes.BOLD}>
              Could not start remote control
            </text>
            <text fg={theme.text.muted}>{errorMessage(info.error)}</text>
          </box>
        }
      >
        <Show when={info()} fallback={<text fg={theme.text.muted}>Starting remote control…</text>}>
          <Show
            when={dimensions().height >= 34}
            fallback={
              <scrollbox
                height={Math.max(8, dimensions().height - Math.floor(dimensions().height / 4) - 6)}
                scrollbarOptions={{ visible: false }}
              >
                {content()}
              </scrollbox>
            }
          >
            {content()}
          </Show>
        </Show>
      </Show>
    </DialogLayout>
  )
}
