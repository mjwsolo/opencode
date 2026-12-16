// What went wrong, in words the owner can act on from a phone: what happened, then what to do. The Mac's model
// manager answers in short internal phrases ("a model switch is already in progress"); the /remote proxy answers with
// bare HTTP statuses; a phone that lost its connection only sees a failed fetch.
import { downloadLine, type PendingDownload } from "./picker"

export const UNREACHABLE =
  "Can't reach your Mac. Check that it is awake and connected (Tailscale on, same account), then try again."
/** The chat's banner (and the chat screen) on the phone while the Mac cannot be reached. */
export const MAC_OFFLINE_TITLE = "Your Mac is offline or LocalCode isn't running."
export const MAC_OFFLINE_DETAIL = "The chat will continue when it's back."
export const MAC_OFFLINE = `${MAC_OFFLINE_TITLE} ${MAC_OFFLINE_DETAIL}`
export const NOT_ANSWERING = "LocalCode on your Mac is not answering. It may be restarting: try again in a moment."
export const TOO_OLD = "LocalCode on your Mac does not offer this yet. Update LocalCode on the Mac."

const KNOWN: [RegExp, string][] = [
  [/a model switch is already in progress/i, "Another model is loading right now. Wait for it to finish, then try again."],
  [/a request is active|server activity cannot be verified/i, "A reply is still running. Stop it or wait for it to finish, then switch."],
  [/another request is active/i, "The model is downloaded, but a reply is still running. Wait for it to finish, then switch again."],
  [/is still downloading/i, "That model is still downloading. Switch to it when the download finishes."],
  [/no download in progress/i, "There is no download to stop."],
  [/^no model (is )?loaded( and ready)?$/i, "No model is loaded. Pick one in Models first."],
  [/a benchmark is already running/i, "A benchmark is already running. Wait for it to finish."],
  [/^unknown group /i, "LocalCode does not know this model any more. Close this screen and open Models again."],
  [/^invalid filename$/i, "LocalCode could not use that file name. Pick the model again from the list."],
  [/is not a file of /i, "That file is no longer listed for this model on Hugging Face. Open the model again and pick a size."],
  [/could not begin the model switch/i, "The switch could not start. Check that the models folder on your Mac is available, then try again."],
  [/llama-server failed to load the model/i, "The model could not load. Try again, or pick another model or a smaller version."],
  [/model server is unavailable/i, "The model stopped answering. Open Models to load it again, or pick another one."],
]

/** A plain-English version of an error from the Mac, or the message itself when it is already readable. */
export function friendlyError(message: string | undefined): string {
  // Log files live on the Mac; pointing a phone at them only adds noise.
  const text = (message ?? "")
    .replace(/\s*\((?:see )?[^()]*\b(?:server|supervisor)\.log\b[^()]*\)/gi, "")
    .replace(/[;.]?\s*See (?:server|supervisor)\.log[^.]*\.?/gi, ".")
    .replace(/\.\.+/g, ".")
    .trim()
  if (!text) return "Something went wrong on your Mac. Try again."
  for (const [pattern, plain] of KNOWN) if (pattern.test(text)) return plain
  // Raw technical failures that should never reach the screen as they are.
  if (/econnrefused|connection refused|failed to fetch|networkerror|load failed|network connection was lost/i.test(text))
    return UNREACHABLE
  if (/^[A-Z][A-Za-z]*Error: /.test(text)) return `Something went wrong on your Mac (${text.split(":")[0]}). Try again.`
  return text.charAt(0).toUpperCase() + text.slice(1)
}

/** The error for an HTTP status from the /remote proxy, when the body did not say. */
export function httpError(status: number): string {
  if (status === 404) return TOO_OLD
  if (status === 401 || status === 403)
    return "Your Mac did not let this device do that. If you signed it out, allow it again from LocalCode on your Mac."
  if (status === 502 || status === 503 || status === 504) return NOT_ANSWERING
  return `LocalCode on your Mac could not do that (error ${status}). Try again.`
}

export type ModelState = {
  state: "idle" | "downloading" | "loading" | "ready" | "error" | "stopped" | string
  current?: string | null
  model?: string
  detail?: string
  pct?: number | null
  bench_running?: boolean
  /** Unfinished downloads (running or paused); they survive a restart of LocalCode on the Mac. */
  downloads?: PendingDownload[]
}

export type Notice = { tone: "info" | "danger"; text: string; action?: "models" | "server" } | undefined

const seconds = (since: number | undefined, now: number) =>
  since == null ? "" : ` ${Math.max(0, Math.round((now - since) / 1000))} s`

/**
 * What the chat on the phone should say about the Mac's model, or nothing when it is ready. `unreachable` is set when
 * the status itself could not be read; `since` is when the current load started (for the elapsed time).
 */
export function modelNotice(st: ModelState | undefined, opts: { unreachable?: boolean; since?: number; now?: number } = {}): Notice {
  const now = opts.now ?? Date.now()
  if (opts.unreachable) return { tone: "danger", text: MAC_OFFLINE }
  if (!st) return undefined
  if (st.bench_running) return { tone: "info", text: "A benchmark is running on your Mac. Chat continues when it finishes." }
  const name = st.model || st.current || "the model"
  // A download running in the background: shown while the model chats too, so it is never out of sight.
  const dl = st.downloads?.find((d) => d.running) ?? st.downloads?.[0]
  const downloadText = dl ? `${dl.display_name}: ${downloadLine(dl)}` : ""
  if (st.state === "ready") return dl?.running ? { tone: "info", text: downloadText, action: "models" } : undefined
  if (st.state === "loading") return { tone: "info", text: `Loading ${name} into memory…${seconds(opts.since, now)}` }
  if (st.state === "downloading")
    return { tone: "info", text: `Downloading ${name}${st.pct == null ? "…" : `, ${Math.round(st.pct)}%`}` }
  if (st.state === "error")
    return { tone: "danger", text: friendlyError(st.detail || `${name} stopped.`), action: "models" }
  if (st.state === "stopped")
    return { tone: "danger", text: "The model server on your Mac is stopped. Start it to chat.", action: "server" }
  if (dl?.running && st.state === "idle") return { tone: "info", text: `No model is loaded yet. ${downloadText}`, action: "models" }
  if (dl && st.state === "idle")
    return { tone: "danger", text: `No model is loaded on your Mac. ${downloadText}. Resume it in Models, or pick another.`, action: "models" }
  return { tone: "danger", text: "No model is loaded on your Mac. Pick one to start chatting.", action: "models" }
}
