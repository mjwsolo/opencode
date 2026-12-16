// The Mac's Permissions switches in the phone's Settings, as on the Mac (/settings: Permissions, Sandbox shell commands,
// Allow network in sandbox). They read and write the same settings file, so both screens always agree. Without
// LocalCode's model manager (not behind /remote) the page keeps its own row.
import { Select } from "@opencode/ui/select"
import { Switch } from "@opencode/ui/switch"
import { createResource, createSignal, Show, type JSX } from "solid-js"
import { SettingsRow } from "@/settings/row"
import { getSettings, localcodeAvailable, setSettings, type PhoneSettings } from "./sheet"
import { setThinkingSetting, THINKING_LABELS, THINKING_SETTING } from "./thinking"
import { friendlyError, UNREACHABLE } from "./errors"

type Plugin = { key: string; name: string; summary: string; installed: boolean; enabled?: boolean; detail?: string; busy?: boolean }

// Computer use on or off, as in the Mac's /plugins. Installing it and granting its macOS permissions need the Mac.
function ComputerUse(props: { onError: (text: string) => void }) {
  const [plugin, setPlugin] = createSignal<Plugin>()
  const read = () =>
    fetch("/localcode/plugins", { credentials: "same-origin", cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<{ plugins: Plugin[] }>) : undefined))
      .then((body) => setPlugin(body?.plugins.find((p) => p.key === "computer-use")))
      .catch(() => undefined)
  void read()
  const toggle = async (on: boolean) => {
    props.onError("")
    const res = await fetch("/localcode/plugins/enable", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ key: "computer-use", on }),
    }).catch(() => undefined)
    if (!res) return props.onError(UNREACHABLE)
    const body = (await res.json().catch(() => ({}))) as { error?: string }
    if (!res.ok || body.error) props.onError(friendlyError(body.error ?? `error ${res.status}`))
    await read()
  }
  return (
    <Show when={plugin()}>
      {(p) => (
        <SettingsRow
          title={p().name}
          description={
            p().installed
              ? `${p().summary}${p().enabled && p().detail && p().detail !== "Ready." ? ` ${p().detail} on your Mac.` : ""}`
              : "Not installed. Install it in LocalCode on your Mac (Settings, Plugins): it needs macOS permissions granted there."
          }
        >
          <Show when={p().installed}>
            <div data-action="localcode-computer-use">
              <Switch checked={p().enabled === true} disabled={p().busy} onChange={(on) => void toggle(on)} />
            </div>
          </Show>
        </SettingsRow>
      )}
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
