/**
 * localcode voice: push-to-talk speech-to-text and read-aloud, entirely local.
 * The launcher's supervisor records the mic (PortAudio), transcribes with
 * whisper.cpp in a private venv as you speak, and speaks with macOS `say`; the
 * TUI only calls its control API and shows the words as they arrive. Nothing
 * here touches the network.
 */
import { createSignal } from "solid-js"
import { controlUrl, controlFetch } from "../util/localcode"
import { DialogConfirm } from "../ui/dialog-confirm"
import type { DialogContext } from "../ui/dialog"

type VoiceStatus = {
  ready: boolean
  setup_needed?: boolean
  needs?: { runtime_mb: number; model_mb: number }
  recording: boolean
  detail?: string
}

export async function voiceStatus(): Promise<VoiceStatus | undefined> {
  if (!controlUrl()) return undefined
  try {
    const r = await controlFetch("/voice/status", { signal: AbortSignal.timeout(5000) })
    return (await r.json()) as VoiceStatus
  } catch {
    return undefined
  }
}

/**
 * Voice needs two one-time downloads (whisper runtime + speech model). Nothing is
 * fetched until the user confirms here, with the sizes in front of them.
 * Resolves true when voice is ready to use.
 */
export async function ensureVoiceReady(
  dialog: DialogContext,
  toast: { show: (t: { variant: "info" | "success" | "error" | "warning"; title?: string; message: string; duration?: number }) => void },
): Promise<boolean> {
  const st = await voiceStatus()
  if (!st) {
    toast.show({ variant: "error", title: "Voice", message: "Voice needs LocalCode started with the localcode command.", duration: 5000 })
    return false
  }
  if (st.ready) return true
  const needs = st.needs ?? { runtime_mb: 60, model_mb: 514 }
  const totalMb = (needs.runtime_mb ?? 0) + (needs.model_mb ?? 0)
  const ok = await new Promise<boolean>((resolve) => {
    dialog.replace(() => (
      <DialogConfirm
        title="Set up voice?"
        message={`Runs on this Mac. One-time download: ${totalMb} MB.`}
        label={{ confirm: "Download and enable" }}
        onConfirm={() => resolve(true)}
        onCancel={() => resolve(false)}
      />
    ), () => resolve(false))
  })
  dialog.clear()
  if (!ok) return false
  toast.show({ variant: "info", title: "Voice", message: "Setting up voice…", duration: 15 * 60_000 })
  let last = ""
  const timer = setInterval(async () => {
    const s = await voiceStatus()
    if (s?.detail && s.detail !== last) {
      last = s.detail
      toast.show({ variant: "info", title: "Voice", message: s.detail, duration: 15 * 60_000 })
    }
  }, 2000)
  const res = await post<{ ok?: boolean }>("/voice/setup").catch((e) => ({ error: String(e) }))
  clearInterval(timer)
  if (res.error) {
    toast.show({ variant: "error", title: "Voice", message: res.error, duration: 8000 })
    return false
  }
  toast.show({ variant: "success", title: "Voice", message: "Voice is ready · hold space to talk", duration: 4000 })
  return true
}

const [recording, setRecording] = createSignal(false)
export const voiceRecording = recording

async function post<T>(path: string, body: unknown = {}): Promise<T & { error?: string }> {
  // One retry on a dropped connection: the supervisor answers with Connection: close,
  // and a stale keep-alive socket surfaces as "socket connection was closed".
  for (let attempt = 0; ; attempt++) {
    try {
      const r = await controlFetch(path, {
        method: "POST",
        headers: { "content-type": "application/json", connection: "close" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(20 * 60_000), // first use installs whisper + downloads the speech model
      })
      return (await r.json().catch(() => ({ error: `HTTP ${r.status}` }))) as T & { error?: string }
    } catch (e) {
      const msg = String(e)
      if (attempt === 0 && /socket|ECONNRESET|closed|reset/i.test(msg)) {
        await new Promise((r) => setTimeout(r, 150))
        continue
      }
      return { error: `voice service unreachable (${msg.replace(/^Error:\s*/, "")}); restart the launcher if it persists` } as T & { error?: string }
    }
  }
}

/** Returns an error message, or undefined when recording started. */
export async function voiceStart(): Promise<string | undefined> {
  if (!controlUrl()) return "Voice needs LocalCode started with the localcode command."
  const res = await post<{ ok?: boolean }>("/voice/start").catch((e) => ({ error: String(e) }))
  if (res.error) return res.error
  setRecording(true)
  return undefined
}

/** What has been heard so far, while recording. Empty when the supervisor is older or nothing is said yet. */
export async function voicePartial(): Promise<string> {
  try {
    const r = await controlFetch("/voice/partial", { signal: AbortSignal.timeout(900) })
    const p = (await r.json()) as { text?: string; recording?: boolean }
    return p.recording ? (p.text ?? "") : ""
  } catch {
    return ""
  }
}

export async function voiceStop(): Promise<{ text?: string; error?: string }> {
  setRecording(false)
  return post<{ text?: string }>("/voice/stop").catch((e) => ({ error: String(e) }))
}

export async function voiceSpeak(text: string): Promise<{ error?: string; speaking?: boolean }> {
  if (!controlUrl()) return { error: "Voice needs LocalCode started with the localcode command." }
  return post<{ speaking?: boolean }>("/voice/speak", { text }).catch((e) => ({ error: String(e) }))
}
