import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js"
import { renderUnicodeCompact } from "uqr"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { phoneChatLink, remoteHost, remoteURL, type RemoteState, type RemoteTailscale } from "../remote"
import { DialogConfig } from "./dialog-config"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { Link } from "../ui/link"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

// /remote: control this session from an iPhone over Tailscale, set up without leaving LocalCode. The dialog follows
// Tailscale's live state and moves on by itself: install Tailscale on this Mac (size shown, one macOS password prompt),
// sign in (QR code), add the iPhone (QR code to the App Store, detected when it joins), then open: the QR code is this
// Mac's address. Devices signed in to the same Tailscale account just open it, with no pairing; the owner can sign one
// out here and allow it again. See cli services/remote-access.ts for security.
//
// "Continue on phone" (/phone, or c here when /remote is opened from a chat) is the same dialog showing a code for the
// chat open on the Mac: the phone opens that chat directly, shares it live with the Mac, and either side can carry on.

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

export const CONTINUE_TEXT =
  "Scan with your phone camera. It opens this chat; you can carry on there and come back here any time."

/** /phone with Experimental features off: what it is, and where to switch it on. */
export function DialogPhoneOff() {
  const dialog = useDialog()
  const theme = useTheme().surface("dialog")
  const open = () => dialog.replace(() => <DialogConfig current="experimental.enabled" />)
  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [{ bind: "e", title: "Open Experimental features", group: "Dialog", run: open }],
  }))
  return (
    <DialogLayout
      header={<DialogHeader title="Continue on phone · Experimental" />}
      footer={{ actions: { primary: [{ title: "open settings", key: "e", onTrigger: open }] } }}
    >
      <box gap={1}>
        <text fg={theme.text.base} wrapMode="word">
          Continue on phone opens this chat on your iPhone, so you can carry on there and come back here any time. It is
          still experimental, so it is off for now.
        </text>
        <text fg={theme.text.base} wrapMode="word">
          To turn it on: /settings, Experimental features, on. Then run /phone again.
        </text>
        <text fg={theme.text.muted}>Press e to open that setting.</text>
      </box>
    </DialogLayout>
  )
}

export function DialogRemote(props: { sessionID?: string; view?: "chat" | "devices" } = {}) {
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
  const [share, setShare] = createSignal<{ state: RemoteState; link?: string }>()
  const [live, setLive] = createSignal<RemoteState | undefined>(host?.state())
  const [attempt, setAttempt] = createSignal(0)
  // With a chat open: "chat" shows the code for that chat (/phone), "devices" the address and device list (/remote).
  const [view, setView] = createSignal<"chat" | "devices">(props.sessionID ? (props.view ?? "devices") : "devices")
  const chatLink = createMemo(() => {
    const state = live() ?? share()?.state
    const first = state?.addresses[0]
    if (!props.sessionID || !state || !first || state.problem) return undefined
    return phoneChatLink(first, state.port, props.sessionID)
  })
  const toggleView = () => {
    if (!props.sessionID || phase() !== "share") return
    setView((value) => (value === "chat" ? "devices" : "chat"))
  }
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

  // Once Tailscale is ready, open the listener and show this Mac's address.
  createEffect(() => {
    if (phase() !== "share" || !host) return
    attempt()
    void host
      .start()
      .then((state) => {
        setLive(state)
        const first = state.addresses[0]
        if (!first || state.problem) return setShare({ state })
        setShare({ state, link: `${remoteURL(first, state.port)}/` })
      })
      .catch((error) => setFailure(errorMessage(error)))
  })

  if (host) {
    const unsubscribe = host.onChange(() => setLive(host.state()))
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

  // Signed-in devices first, then signed-out ones, numbered 1 to 9 in that order: a number signs a device out or allows
  // a signed-out one again.
  const entries = createMemo(() => {
    const state = live()
    return [
      ...(state?.devices ?? []).map((device) => ({ kind: "in" as const, device })),
      ...(state?.signedOut ?? []).map((node) => ({ kind: "out" as const, node })),
    ].slice(0, 9)
  })
  const pick = (index: number) => {
    const entry = entries()[index]
    if (!host || !entry || phase() !== "share") return
    if (entry.kind === "in") {
      if (host.signOut(entry.device.id))
        toast.show({ variant: "info", message: `${entry.device.name} was signed out. Press ${index + 1} again to allow it.` })
      else
        toast.show({
          variant: "error",
          message: "Signed out in this window, but the sign-out could not be saved. Quit every LocalCode window to be sure.",
        })
      return
    }
    if (host.allow(entry.node.node)) toast.show({ variant: "success", message: `${entry.node.name} can use LocalCode again` })
    else toast.show({ variant: "warning", message: `${entry.node.name} is allowed in this window only; it could not be saved.` })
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
    if (host.revoke()) toast.show({ variant: "info", message: "Every device was signed out. Allow one again with its number." })
    else
      toast.show({
        variant: "error",
        message: "Devices are signed out in this window, but the sign-out could not be saved. Quit every LocalCode window to be sure.",
      })
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      ...["1", "2", "3", "4", "5", "6", "7", "8", "9"].map((key) => ({
        bind: key,
        title: `Sign out or allow device ${key}`,
        group: "Dialog",
        run: () => pick(Number(key) - 1),
      })),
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
      { bind: "n", title: "Try again", group: "Dialog", run: () => setAttempt((value) => value + 1) },
      { bind: "r", title: "Sign out all devices", group: "Dialog", run: revokeAll },
      { bind: "s", title: "Stop sharing", group: "Dialog", run: stop },
      { bind: "c", title: "Switch between this chat and all devices", group: "Dialog", run: toggleView },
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
      {["Set up Tailscale", "Sign in", "Add your iPhone", "Open it"].map((name, index) =>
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
    const offline = (ts()?.phones.length ?? 0) > 0 && !ts()?.phones.some((phone) => phone.online)
    const offlineNote = (
      <Show when={offline}>
        <text fg={theme.text.feedback.warning.base} wrapMode="word">
          Your iPhone is not connected to Tailscale right now: open the Tailscale app on it and switch it on.
        </text>
      </Show>
    )
    const chat = chatLink()
    if (view() === "chat" && chat)
      return layout(
        <>
          {steps(3)}
          <box gap={1}>
            <text fg={theme.text.base} attributes={TextAttributes.BOLD}>
              Continue on your phone
            </text>
            <text fg={theme.text.base} wrapMode="word">
              {CONTINUE_TEXT}
            </text>
            {offlineNote}
            <Link href={chat} fg={theme.text.base}>
              {chat}
            </Link>
          </box>
          <text fg={theme.text.muted} wrapMode="word">
            Messages show on both as they are written, and a question or permission answered on one goes away on the
            other. Your phone needs this Mac awake with LocalCode open.
          </text>
          <text fg={theme.text.muted} wrapMode="word">
            Press c for all devices and the address for any chat. Sharing ends when you press s or quit LocalCode.
          </text>
        </>,
        chat,
      )
    const list = entries()
    return layout(
      <>
        {steps(3)}
        <box gap={1}>
          <text fg={theme.text.base} wrapMode="word">
            Point your iPhone camera at the code and open the link. Any device signed in to your Tailscale account opens
            LocalCode with nothing more to do. Other Tailscale accounts are refused.
          </text>
          {offlineNote}
          <text fg={theme.text.muted} wrapMode="word">
            In Safari, Share, then Add to Home Screen keeps LocalCode one tap away.
          </text>
          <Show when={chat}>
            <text fg={theme.text.base} wrapMode="word">
              Press c for a code that opens this chat on your phone.
            </text>
          </Show>
          <Show when={value.link}>
            {(link) => (
              <Link href={link()} fg={theme.text.base}>
                {link()}
              </Link>
            )}
          </Show>
        </box>
        <box>
          <text fg={theme.text.muted}>Devices</text>
          <Show when={list.length > 0} fallback={<text fg={theme.text.muted}>none yet</text>}>
            <For each={list}>
              {(entry, index) =>
                entry.kind === "in" ? (
                  <text fg={theme.text.base}>
                    {index() + 1}  {entry.device.name} · last used {new Date(entry.device.lastSeen).toLocaleDateString()}
                  </text>
                ) : (
                  <text fg={theme.text.muted}>
                    {index() + 1}  {entry.node.name} · signed out {new Date(entry.node.at).toLocaleDateString()}
                  </text>
                )
              }
            </For>
          </Show>
        </box>
        <text fg={theme.text.muted} wrapMode="word">
          Press a device's number to sign it out; it stays out until you press its number again. Every device on your
          Tailscale account can do anything you can do in LocalCode, including running commands on this Mac. Sharing
          ends when you press s or quit LocalCode.
        </text>
        <text fg={theme.text.muted} wrapMode="word">
          Experimental: it may change. Tell us what works and what breaks at github.com/mjwsolo/localcode/issues.
        </text>
      </>,
      value.link,
    )
  }

  const footer = () => {
    const p = phase()
    if (p === "share")
      return {
        secondary: [
          { title: "stop", key: "s", onTrigger: stop },
          ...(chatLink() ? [{ title: view() === "chat" ? "all devices" : "this chat", key: "c", onTrigger: toggleView }] : []),
        ],
        primary: [{ title: "sign out every device", key: "r", onTrigger: revokeAll }],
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
    <DialogLayout header={<DialogHeader
          title={
            phase() === "share" && view() === "chat" && chatLink()
              ? "Continue on phone · Experimental"
              : "Remote control · Experimental"
          }
        />} footer={{ actions: footer() ?? {} }}>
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
