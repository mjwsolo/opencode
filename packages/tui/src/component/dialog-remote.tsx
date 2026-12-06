import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { renderUnicodeCompact } from "uqr"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { remoteHost, remoteURL, type RemoteState, type RemoteTailscale } from "../remote"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { Link } from "../ui/link"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

// /remote: control this session from an iPhone over Tailscale, set up without leaving LocalCode. The dialog follows
// Tailscale's live state and moves on by itself: install Tailscale on this Mac (size shown, one macOS password prompt),
// sign in (QR code), add the iPhone (QR code to the App Store, detected when it joins), then pair: the QR code is a
// one-time link, and the owner types the six digits the iPhone shows. See cli services/remote-access.ts for security.

type Phase = "loading" | "install" | "installing" | "starting" | "signin" | "phone" | "share"

function phaseOf(ts: RemoteTailscale | undefined, installing: boolean, phoneSkipped: boolean): Phase {
  if (installing) return "installing"
  if (!ts) return "loading"
  if (ts.installed === "none") return "install"
  if (ts.backend === "NeedsLogin" || ts.backend === "NeedsMachineAuth") return "signin"
  if (ts.backend !== "Running") return "starting"
  if (ts.phones.length === 0 && !phoneSkipped) return "phone"
  return "share"
}

function megabytes(bytes: number | undefined) {
  return bytes ? `${(bytes / 1_000_000).toFixed(1)} MB` : "about 16 MB"
}

export function DialogRemote() {
  const dialog = useDialog()
  const toast = useToast()
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const host = remoteHost()
  const [ts, setTs] = createSignal<RemoteTailscale>()
  const [size, setSize] = createSignal<number>()
  const [installing, setInstalling] = createSignal(false)
  const [step, setStep] = createSignal("")
  const [failure, setFailure] = createSignal<string>()
  const [phoneSkipped, setPhoneSkipped] = createSignal(false)
  const [share, setShare] = createSignal<{ state: RemoteState; link?: string; minutes: number }>()
  const [live, setLive] = createSignal<RemoteState | undefined>(host?.state())
  const [typed, setTyped] = createSignal("")
  const [codeAttempt, setCodeAttempt] = createSignal(0)
  let connectAsked = false
  const abort = new AbortController()

  dialog.setSize("large")
  dialog.setCentered(true)

  const phase = createMemo(() => phaseOf(ts(), installing(), phoneSkipped()))

  // Follow Tailscale's state while the dialog is open: sign-in links, the iPhone joining, the Mac connecting.
  const poll = async () => {
    if (!host) return
    const next = await host.tailscale.status().catch(() => undefined)
    if (next) setTs(next)
  }
  void poll()
  const timer = setInterval(() => void poll(), 2000)
  onCleanup(() => {
    clearInterval(timer)
    abort.abort()
    host?.cancelPairing()
  })

  // Ask Tailscale to connect (and so to produce a sign-in link) once it is installed but not running.
  createEffect(() => {
    const value = ts()
    if (!host || !value || value.installed === "none" || installing()) return
    const needsUp = value.backend !== "Running" && !(value.backend === "NeedsLogin" && value.authURL)
    if (needsUp && !connectAsked) {
      connectAsked = true
      host.tailscale.connect()
    }
  })

  // The size is asked only once the owner chose to install, so nothing reaches the network before that.
  const [asked, setAsked] = createSignal(false)
  const ask = () => {
    if (!host || phase() !== "install" || ts()?.install !== "pkg" || asked()) return
    setAsked(true)
    void host.tailscale.installSize().then((bytes) => setSize(bytes ?? 0))
  }

  // Once Tailscale is ready, open the listener and show a fresh one-time pairing code.
  createEffect(() => {
    if (phase() !== "share" || !host) return
    codeAttempt()
    void host
      .start()
      .then((state) => {
        setLive(state)
        const first = state.addresses[0]
        if (!first || state.problem) return setShare({ state, minutes: 0 })
        const pairing = host.pair()
        setShare({
          state,
          link: `${remoteURL(first, state.port)}/auth/connect/${pairing.code}`,
          minutes: Math.round(pairing.expiresIn / 60),
        })
      })
      .catch((error) => setFailure(errorMessage(error)))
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

  const install = () => {
    if (!host || phase() !== "install" || ts()?.install !== "pkg" || !asked() || size() === undefined) return
    setFailure(undefined)
    setInstalling(true)
    setStep("Starting…")
    void host.tailscale
      .install(setStep, abort.signal)
      .then(() => {
        connectAsked = false
        return poll()
      })
      .catch((error) => setFailure(errorMessage(error)))
      .finally(() => setInstalling(false))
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
      setCodeAttempt((value) => value + 1)
    } else if (result === "denied") {
      toast.show({ variant: "error", message: "Wrong digits three times; the request was denied" })
      setCodeAttempt((value) => value + 1)
    } else toast.show({ variant: "warning", message: "Those digits do not match the iPhone. Try again." })
  }
  const deny = () => {
    const current = request()
    if (!host || !current) return
    setTyped("")
    host.deny(current.id)
    toast.show({ variant: "info", message: `${current.name} was denied` })
    setCodeAttempt((value) => value + 1)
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
    if (host.revoke()) toast.show({ variant: "info", message: "All paired devices signed out" })
    else
      toast.show({
        variant: "error",
        message: "Devices are signed out in this window, but the sign-out could not be saved. Quit every LocalCode window to be sure.",
      })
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
      { bind: "i", title: "Install Tailscale", group: "Dialog", run: ask },
      { bind: "y", title: "Download and install Tailscale", group: "Dialog", run: install },
      {
        bind: "o",
        title: "Open sign-in in the browser",
        group: "Dialog",
        run: () => {
          const url = ts()?.authURL
          if (url && host) host.tailscale.open(url)
        },
      },
      { bind: "p", title: "My iPhone already has Tailscale", group: "Dialog", run: () => setPhoneSkipped(true) },
      { bind: "n", title: "New code", group: "Dialog", run: () => setCodeAttempt((value) => value + 1) },
      { bind: "r", title: "Sign out all devices", group: "Dialog", run: revokeAll },
      { bind: "s", title: "Stop sharing", group: "Dialog", run: stop },
    ],
  }))

  const horizontal = createMemo(() => dimensions().width >= 100)
  const qr = (value: string) => <text fg={theme.text.base}>{renderUnicodeCompact(value, { border: 1 })}</text>

  // Text on the left, a QR code on the right (or below on narrow terminals).
  const layout = (left: JSX.Element, code?: string) => (
    <box flexDirection={horizontal() ? "row" : "column"} alignItems={horizontal() ? "flex-start" : "center"} gap={2}>
      <box width={horizontal() ? 46 : "100%"} flexShrink={0} gap={1}>
        {left}
      </box>
      <Show when={code}>
        {(value) => (
          <box flexGrow={horizontal() ? 1 : 0} flexShrink={0} alignItems={horizontal() ? "flex-end" : "center"}>
            {qr(value())}
          </box>
        )}
      </Show>
    </box>
  )

  const steps = (current: number) => (
    <text fg={theme.text.muted}>
      {["Set up Tailscale", "Sign in", "Add your iPhone", "Pair"].map((name, index) =>
        index === current ? `● ${name}` : index < current ? `✓ ${name}` : `○ ${name}`,
      ).join("   ")}
    </text>
  )

  const body = () => {
    switch (phase()) {
      case "loading":
        return <text fg={theme.text.muted}>Checking Tailscale…</text>
      case "install":
        return layout(
          <>
            {steps(0)}
            <text fg={theme.text.base} wrapMode="word">
              Remote control runs over Tailscale: encrypted end to end, and only your own devices can reach this Mac.
            </text>
            <Show
              when={ts()?.install === "pkg"}
              fallback={
                <text fg={theme.text.base} wrapMode="word">
                  Get Tailscale from the Mac App Store, then come back: this screen moves on by itself.
                </text>
              }
            >
              <Show
                when={asked() && size() !== undefined}
                fallback={
                  <>
                    <text fg={theme.text.base} wrapMode="word">
                      LocalCode can install Tailscale's official app for you. macOS asks for your password once, and
                      LocalCode installs it only if Apple confirms it is signed by Tailscale Inc.
                    </text>
                    <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                      {asked() ? "Checking the download size…" : "Press i to install Tailscale."}
                    </text>
                  </>
                }
              >
                <text fg={theme.text.base} wrapMode="word">
                  Download Tailscale from tailscale.com ({size() ? megabytes(size()) : "size unknown"}) and install it?
                </text>
                <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
                  Press y to download and install.
                </text>
              </Show>
            </Show>
          </>,
        )
      case "installing":
        return layout(
          <>
            {steps(0)}
            <text fg={theme.text.base}>Setting up Tailscale…</text>
            <text fg={theme.text.muted} wrapMode="word">
              {step()}
            </text>
          </>,
        )
      case "starting":
        return layout(
          <>
            {steps(1)}
            <text fg={theme.text.muted}>Starting Tailscale…</text>
          </>,
        )
      case "signin": {
        const url = ts()?.authURL
        return layout(
          <>
            {steps(1)}
            <text fg={theme.text.base} wrapMode="word">
              Sign in to Tailscale: point your iPhone camera at the code. Use an account you will also use in Tailscale
              on your iPhone (Apple, Google, GitHub or Microsoft).
            </text>
            <Show when={url} fallback={<text fg={theme.text.muted}>Getting a sign-in link…</text>}>
              {(value) => (
                <>
                  <Link href={value()} fg={theme.text.base}>
                    {value()}
                  </Link>
                  <text fg={theme.text.muted}>Or press o to sign in in this Mac's browser.</text>
                </>
              )}
            </Show>
          </>,
          url,
        )
      }
      case "phone":
        return layout(
          <>
            {steps(2)}
            <text fg={theme.text.base} wrapMode="word">
              This Mac is on Tailscale{ts()?.name ? ` as ${ts()!.name}` : ""}. Now your iPhone: scan the code to get
              Tailscale from the App Store, open it and sign in with the same account.
            </text>
            <text fg={theme.text.muted} wrapMode="word">
              This screen moves on by itself when your iPhone joins. Already set up? Press p.
            </text>
          </>,
          host?.tailscale.iphoneAppURL,
        )
      case "share":
        return shareBody()
    }
  }

  const shareBody = () => {
    const value = share()
    const state = live() ?? value?.state
    if (!value || !state) return <text fg={theme.text.muted}>Starting remote control…</text>
    if (state.problem === "network-overlap")
      return layout(
        <>
          {steps(3)}
          <text fg={theme.text.feedback.warning.base} wrapMode="word">
            This Mac's Wi-Fi or Ethernet network uses the same addresses as Tailscale (common on hotel, carrier and
            some office networks), so a device on that network could pose as one of yours. Remote control stays off
            here. Switch to another network, or turn that one off, then press n.
          </text>
        </>,
      )
    const pendingRequest = request()
    const offline = (ts()?.phones.length ?? 0) > 0 && !ts()?.phones.some((phone) => phone.online)
    return layout(
      <>
        {steps(3)}
        <Show
          when={pendingRequest}
          fallback={
            <box gap={1}>
              <text fg={theme.text.base} wrapMode="word">
                Point your iPhone camera at the code and tap the link. Then type the six digits the iPhone shows.
              </text>
              <Show when={offline}>
                <text fg={theme.text.feedback.warning.base} wrapMode="word">
                  Your iPhone is not connected to Tailscale right now: open the Tailscale app on it and switch it on.
                </text>
              </Show>
              <text fg={theme.text.muted} wrapMode="word">
                The code works once, for {value.minutes} minutes. In Safari, Share, then Add to Home Screen keeps
                LocalCode one tap away.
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
                yourself: it will be able to do anything you can do in LocalCode, including running commands on this
                Mac. Signing it out later ends its access but does not undo what it did. Press d to deny.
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
        <text fg={theme.text.muted} wrapMode="word">
          Experimental: it may change. Tell us what works and what breaks at github.com/mjwsolo/localcode/issues.
        </text>
      </>,
      pendingRequest ? undefined : value.link,
    )
  }

  const footer = () => {
    const p = phase()
    if (p === "share")
      return {
        secondary: [
          { title: "stop", key: "s", onTrigger: stop },
          { title: "sign out devices", key: "r", onTrigger: revokeAll },
        ],
        primary: request()
          ? [{ title: "deny", key: "d", onTrigger: deny }]
          : [{ title: "new code", key: "n", onTrigger: () => setCodeAttempt((value) => value + 1) }],
      }
    if (p === "install" && ts()?.install === "pkg")
      return asked() && size() !== undefined
        ? { primary: [{ title: "download and install", key: "y", onTrigger: install }] }
        : { primary: [{ title: "install Tailscale", key: "i", onTrigger: ask }] }
    if (p === "signin" && ts()?.authURL)
      return { primary: [{ title: "open in browser", key: "o", onTrigger: () => host?.tailscale.open(ts()!.authURL!) }] }
    if (p === "phone") return { primary: [{ title: "already set up", key: "p", onTrigger: () => setPhoneSkipped(true) }] }
    return undefined
  }

  return (
    <DialogLayout header={<DialogHeader title="Remote control · Experimental" />} footer={{ actions: footer() ?? {} }}>
      <Show
        when={host}
        fallback={<text fg={theme.text.muted}>Remote control is only available when LocalCode runs its own server.</text>}
      >
        <Show when={failure()}>
          {(message) => (
            <box marginBottom={1}>
              <text fg={theme.text.feedback.error.base} attributes={TextAttributes.BOLD}>
                Something went wrong
              </text>
              <text fg={theme.text.muted} wrapMode="word">
                {message()}
              </text>
            </box>
          )}
        </Show>
        <Show
          when={dimensions().height >= 34}
          fallback={
            <scrollbox
              height={Math.max(8, dimensions().height - Math.floor(dimensions().height / 4) - 6)}
              scrollbarOptions={{ visible: false }}
            >
              {body()}
            </scrollbox>
          }
        >
          {body()}
        </Show>
      </Show>
    </DialogLayout>
  )
}
