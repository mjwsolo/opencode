// The Mac's Permissions switches in the phone's Settings, as on the Mac (/settings: Permissions, Sandbox shell commands,
// Allow network in sandbox). They read and write the same settings file, so both screens always agree. Without
// LocalCode's model manager (not behind /remote) the page keeps its own row.
import { Select } from "@opencode/ui/select"
import { Switch } from "@opencode/ui/switch"
import { createResource, createSignal, onCleanup, Show, type JSX } from "solid-js"
import { SettingsRow } from "@/settings/row"
import { getSettings, localcodeAvailable, setSettings, type PhoneSettings } from "./sheet"
import { setThinkingSetting, THINKING_LABELS, THINKING_SETTING } from "./thinking"
import { friendlyError, UNREACHABLE } from "./errors"
import { pluginView, type Plugin } from "./plugins-state"
import { TelegramRow } from "./telegram-row"

// Computer use, as in the Mac's plugins screen: install (asks first, with its size), on or off, and what macOS
// still needs, in plain words. The permission guide opens on the Mac's screen: the switches can only be flipped there.
export function ComputerUse(props: { onError: (text: string) => void }) {
  const [plugin, setPlugin] = createSignal<Plugin>()
  const [confirming, setConfirming] = createSignal(false)
  const [sending, setSending] = createSignal(false)
  const read = () =>
    fetch("/localcode/plugins", { credentials: "same-origin", cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<{ plugins: Plugin[] }>) : undefined))
      .then((body) => setPlugin(body?.plugins.find((p) => p.key === "computer-use")))
      .catch(() => undefined)
  void read()
  // Follow an install, and the permission switches being flipped at the Mac.
  const timer = setInterval(() => {
    const state = plugin() && pluginView(plugin()!).state
    if (state === "busy" || state === "needs-permission" || state === "no-session") void read()
  }, 2000)
  onCleanup(() => clearInterval(timer))
  const send = async (action: string, body: Record<string, unknown> = {}) => {
    if (sending()) return
    setSending(true)
    props.onError("")
    try {
      const res = await fetch(`/localcode/plugins/${action}`, {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "computer-use", ...body }),
      }).catch(() => undefined)
      if (!res) return props.onError(UNREACHABLE)
      const out = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok || out.error) props.onError(friendlyError(out.error ?? `error ${res.status}`))
    } finally {
      setSending(false)
      setConfirming(false)
      await read()
    }
  }
  const small = "rounded-[6px] border border-v2-border-border-muted px-3 py-1.5 text-[13px] text-v2-text-text-base disabled:opacity-50"
  return (
    <Show when={plugin()}>
      {(p) => {
        const view = () => pluginView(p())
        return (
          <div data-component="localcode-computer-use" class="flex flex-col gap-2">
            <SettingsRow title={p().name} description={view().text}>
              <Show when={p().installed && !p().busy}>
                <div data-action="localcode-computer-use">
                  <Switch checked={p().enabled === true} disabled={sending()} onChange={(on) => void send("enable", { on })} />
                </div>
              </Show>
            </SettingsRow>
            <Show when={p().error && !p().busy}>
              <span class="px-1 text-[13px] text-v2-text-feedback-danger-base">{friendlyError(p().error)}</span>
            </Show>
            <div class="flex flex-wrap justify-end gap-2 px-1">
              <Show when={p().busy && p().phase === "download"}>
                <button type="button" class={small} onClick={() => void send("cancel")}>
                  Cancel
                </button>
              </Show>
              <Show when={view().state === "not-installed" && !confirming()}>
                <button type="button" class={small} data-action="localcode-computer-use-install" onClick={() => setConfirming(true)}>
                  Install, {p().download_mb} MB
                </button>
              </Show>
              <Show when={view().state === "not-installed" && confirming()}>
                <span class="w-full text-[13px] text-v2-text-text-base">
                  Download {p().download_mb} MB from GitHub and add Cua Driver to Applications on your Mac?
                </span>
                <button type="button" class={small} onClick={() => setConfirming(false)}>
                  Not now
                </button>
                <button type="button" class={small} disabled={sending()} onClick={() => void send("install", { confirm: true })}>
                  Download and install
                </button>
              </Show>
              <Show when={view().state === "needs-permission"}>
                <button type="button" class={small} disabled={sending()} onClick={() => void send("permissions")}>
                  Open the guide on the Mac
                </button>
              </Show>
              <Show when={p().installed && !p().busy && !p().enabled}>
                <button type="button" class={small} disabled={sending()} onClick={() => void send("remove")}>
                  {p().ours === false ? "Stop using it" : "Remove"}
                </button>
              </Show>
            </div>
          </div>
        )
      }}
    </Show>
  )
}

export function LocalCodePermissions(props: { fallback: JSX.Element }) {
  const [available] = createResource(localcodeAvailable)
  const [settings, setLocal] = createSignal<PhoneSettings>()
  const [error, setError] = createSignal("")
  void localcodeAvailable().then((ok) => {
    if (ok) void getSettings().then(setLocal, () => undefined)
  })
  // The report is written on the Mac (its Desktop) and also saved on the phone, ready to share.
  const supportReport = async () => {
    setError("")
    try {
      const res = await fetch("/localcode/support/report", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: "{}",
      })
      const body = (await res.json()) as { text?: string; display?: string; error?: string }
      if (!res.ok || !body.text) throw new Error(body.error || `LocalCode did not answer (${res.status})`)
      const url = URL.createObjectURL(new Blob([body.text], { type: "text/plain" }))
      const link = document.createElement("a")
      link.href = url
      link.download = (body.display ?? "localcode-support.txt").split("/").pop() ?? "localcode-support.txt"
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 10_000)
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }
  const change = (next: Partial<PhoneSettings>) =>
    void setSettings(next).then(
      (saved) => {
        setLocal(saved)
        if (saved.reasoning) setThinkingSetting(saved.reasoning)
      },
      (e) => setError(e instanceof Error ? e.message : String(e)),
    )
  return (
    <Show when={available()} fallback={props.fallback}>
      <Show when={settings()}>
        {(s) => (
          <>
            <Show when={s().reasoning}>
              {(reasoning) => (
                <SettingsRow
                  title="Thinking"
                  description="How long models that can reason think before answering: more is slower, sometimes better. Each model uses its nearest level."
                >
                  <Select
                    data-action="localcode-thinking"
                    options={[...THINKING_SETTING]}
                    current={reasoning()}
                    label={(value) => THINKING_LABELS[value]}
                    placement="bottom-end"
                    gutter={6}
                    onSelect={(value) => value && value !== reasoning() && change({ reasoning: value })}
                  />
                </SettingsRow>
              )}
            </Show>
            <SettingsRow
              title="Accept permission requests automatically"
              description="Off: LocalCode asks before edits and commands. Leaving the sandbox and files outside the project always ask."
            >
              <div data-action="localcode-autoaccept">
                <Switch checked={s().permissions === "autoaccept"} onChange={(on) => change({ permissions: on ? "autoaccept" : "prompt" })} />
              </div>
            </SettingsRow>
            <SettingsRow title="Sandbox shell commands" description="Commands run in the macOS sandbox: the project and caches only, no secrets.">
              <div data-action="localcode-sandbox">
                <Switch checked={s().sandbox} onChange={(on) => change({ sandbox: on })} />
              </div>
            </SettingsRow>
            <SettingsRow title="Allow network in sandbox" description="Off: sandboxed commands reach only this Mac.">
              <div data-action="localcode-sandbox-network">
                <Switch checked={s().sandbox_network} onChange={(on) => change({ sandbox_network: on })} />
              </div>
            </SettingsRow>
            <Show when={s().project_context !== undefined}>
              <SettingsRow title="Use project context" description="Send this project's LOCALCODE.md to the model with every request.">
                <div data-action="localcode-project-context">
                  <Switch checked={s().project_context !== false} onChange={(on) => change({ project_context: on })} />
                </div>
              </SettingsRow>
            </Show>
            <Show when={s().experimental !== undefined}>
              <SettingsRow
                title="Experimental features"
                description="Features still being tested, such as Computer use. They may change. Same switch as on the Mac."
              >
                <div data-action="localcode-experimental">
                  <Switch checked={s().experimental === true} onChange={(on) => change({ experimental: on })} />
                </div>
              </SettingsRow>
            </Show>
            <Show when={s().experimental}>
              <ComputerUse onError={setError} />
              <TelegramRow onError={setError} />
            </Show>
            <SettingsRow
              title="Create a support report"
              description="A file to send the LocalCode team: no chats or code; keys, names and addresses removed. Read it before sending."
            >
              <button
                type="button"
                data-action="localcode-support-report"
                class="rounded-[6px] border border-v2-border-border-muted px-3 py-1.5 text-[13px] text-v2-text-text-base"
                onClick={() => void supportReport()}
              >
                Create
              </button>
            </SettingsRow>
            <Show when={error()}>
              <span class="px-1 text-[13px] text-v2-text-feedback-danger-base">{error()}</span>
            </Show>
          </>
        )}
      </Show>
    </Show>
  )
}
