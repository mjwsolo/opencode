import { TextAttributes } from "@opentui/core"
import { useTerminalDimensions } from "@opentui/solid"
import { createMemo, createResource, createSignal, For, onCleanup, Show } from "solid-js"
import { renderUnicodeCompact } from "uqr"
import { Keymap } from "../context/keymap"
import { useTheme } from "../context/theme"
import { remoteHost, remoteURL, type RemoteAddress } from "../remote"
import { DialogHeader, DialogLayout, useDialog } from "../ui/dialog"
import { Link } from "../ui/link"
import { useToast } from "../ui/toast"
import { errorMessage } from "../util/error"

const LABEL: Record<RemoteAddress["kind"], string> = {
  tailscale: "Tailscale · encrypted, works anywhere",
  lan: "This Wi-Fi · unencrypted, trusted networks only",
  bonjour: "This Wi-Fi, by name",
}

// /remote: control this session from a phone. Sharing goes over Tailscale when this Mac has it; the local Wi-Fi is an
// explicit opt-in (w) because it is plain HTTP. Each QR code is a one-time pairing link; the phone then keeps a
// device sign-in that can be revoked here (r). See cli services/remote-access.ts for the full security model.
export function DialogRemote() {
  const dialog = useDialog()
  const toast = useToast()
  const dimensions = useTerminalDimensions()
  const theme = useTheme().surface("dialog")
  const host = remoteHost()
  const [lan, setLan] = createSignal(host?.state()?.lan ?? false)
  const [attempt, setAttempt] = createSignal(0)

  dialog.setSize("large")
  dialog.setCentered(true)

  const [info, { mutate }] = createResource(
    () => ({ lan: lan(), attempt: attempt() }),
    async (options) => {
      if (!host) throw new Error("Remote control is only available when LocalCode runs its own server.")
      const state = await host.start({ lan: options.lan })
      const pairing = state.addresses.length > 0 ? host.pair() : undefined
      return {
        state,
        links: pairing
          ? state.addresses.map((address) => ({
              address,
              url: `${remoteURL(address, state.port)}/auth/connect/${pairing.code}`,
            }))
          : [],
        minutes: pairing ? Math.round(pairing.expiresIn / 60) : 0,
        tailscale: state.addresses.some((address) => address.kind === "tailscale"),
      }
    },
  )

  if (host) {
    const unsubscribe = host.onPaired((device) => {
      toast.show({ variant: "success", message: `${device.name} paired` })
      // The link is spent; show a fresh one and the new device.
      setAttempt((value) => value + 1)
    })
    onCleanup(unsubscribe)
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
    const value = info()
    if (value) mutate({ ...value, state: { ...value.state, devices: [] } })
  }

  Keymap.createLayer(() => ({
    mode: "modal",
    commands: [
      { bind: "n", title: "New link", group: "Dialog", run: () => setAttempt((value) => value + 1) },
      { bind: "w", title: "Toggle Wi-Fi sharing", group: "Dialog", run: () => setLan((value) => !value) },
      { bind: "r", title: "Sign out all devices", group: "Dialog", run: revokeAll },
      { bind: "s", title: "Stop sharing", group: "Dialog", run: stop },
    ],
  }))

  const horizontal = createMemo(() => dimensions().width >= 100)
  const content = () => {
    const value = info()
    if (!value) return
    const first = value.links[0]
    return (
      <box flexDirection={horizontal() ? "row" : "column"} alignItems={horizontal() ? "flex-start" : "center"} gap={2}>
        <box width={horizontal() ? 44 : "100%"} flexShrink={0} gap={1}>
          <Show
            when={value.links.length > 0}
            fallback={
              <text fg={theme.text.base} wrapMode="word">
                {value.state.lan
                  ? "No network found. Join Wi-Fi, then press n."
                  : "Tailscale is not running on this Mac. For encrypted access from anywhere, install the free Tailscale app on this Mac and your iPhone, sign both in, then press n. Or press w to share on this Wi-Fi."}
              </text>
            }
          >
            <text fg={theme.text.base} wrapMode="word">
              Point your iPhone camera at the code and tap the link. This session opens in Safari.
            </text>
            <text fg={theme.text.muted} wrapMode="word">
              The link works once, for {value.minutes} minutes. In Safari, Share → Add to Home Screen keeps LocalCode one
              tap away.
            </text>
            <For each={value.links}>
              {(link) => (
                <box>
                  <text fg={link.address.kind === "tailscale" ? theme.text.muted : theme.text.feedback.warning.base}>
                    {LABEL[link.address.kind]}
                  </text>
                  <Link href={link.url} fg={theme.text.base}>
                    {link.url}
                  </Link>
                </box>
              )}
            </For>
          </Show>
          <Show when={!value.state.lan && value.tailscale}>
            <text fg={theme.text.muted} wrapMode="word">
              Press w to also share on this Wi-Fi (unencrypted; only on a network you trust).
            </text>
          </Show>
          <box>
            <text fg={theme.text.muted}>Paired devices</text>
            <Show when={value.state.devices.length > 0} fallback={<text fg={theme.text.muted}>none yet</text>}>
              <For each={value.state.devices}>
                {(device) => (
                  <text fg={theme.text.base}>
                    {device.name} · {device.via === "tailscale" ? "Tailscale" : "this Wi-Fi, until sharing stops"}
                  </text>
                )}
              </For>
            </Show>
          </box>
          <text fg={theme.text.muted} wrapMode="word">
            Sharing ends when you press s or quit LocalCode. Press r to sign out every paired device.
          </text>
        </box>
        <Show when={first}>
          {(link) => (
            <box flexGrow={horizontal() ? 1 : 0} flexShrink={0} alignItems={horizontal() ? "flex-end" : "center"}>
              <text fg={theme.text.base}>{renderUnicodeCompact(link().url, { border: 1 })}</text>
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
            { title: lan() ? "Tailscale only" : "share on Wi-Fi", key: "w", onTrigger: () => setLan((value) => !value) },
          ],
          primary: [{ title: "new link", key: "n", onTrigger: () => setAttempt((value) => value + 1) }],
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
