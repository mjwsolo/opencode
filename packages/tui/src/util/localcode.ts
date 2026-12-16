/**
 * The localcode launcher's supervisor: a local control API (LOCALCODE_CONTROL_URL) that owns the
 * model server, downloads, voice and vision. Every request carries the session token.
 */
import { createSignal } from "solid-js"
import { ModelChangeQueue } from "./model-change-queue"

export const LOCALCODE_PROVIDER_ID = "localcode"

export type Status = {
  state: "idle" | "downloading" | "loading" | "ready" | "error"
  model?: string
  current?: string | null
  detail?: string
  pct?: number | null
  vision?: boolean
  vision_available?: boolean
  vision_size_gb?: number
  ctx?: number
  budget?: number
  /** A benchmark is running on the loaded model: chat is held until it ends. */
  bench_running?: boolean
  /** One-time pointer to /import, set by the supervisor the first time other agents' settings are seen. */
  import_hint?: string | null
  /** A model download running in the background, apart from the loaded model. */
  download?: Download | null
}

export type Download = {
  group: string
  filename: string
  model: string
  state: "downloading" | "done" | "error" | "cancelled"
  detail?: string
  pct?: number | null
  size_gb?: number
  /** Seconds left, measured from this download's own speed; absent until it is known. */
  eta_s?: number | null
}

/** "42% · about 3 min left", from the download's measured speed. */
export function downloadProgress(dl: Download) {
  const pct = dl.pct != null ? `${Math.round(dl.pct)}%` : "starting…"
  if (dl.eta_s == null) return pct
  const left = dl.eta_s < 60 ? "under a minute left" : `about ${Math.round(dl.eta_s / 60)} min left`
  return `${pct} · ${left}`
}

export const backgroundDownload = (st: Status | undefined) =>
  st?.download?.state === "downloading" ? st.download : undefined

export const controlUrl = () => (process.env.LOCALCODE_CONTROL_URL ?? "").replace(/\/$/, "")

export function controlFetch(path: string, init: RequestInit = {}) {
  const token = process.env.LOCALCODE_CONTROL_TOKEN
  if (!token) throw new Error("LocalCode control credential is missing")
  return fetch(controlUrl() + path, {
    ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers).entries()), "x-localcode-token": token },
  })
}

export async function getJSON<T>(path: string): Promise<T> {
  // Short: a dead supervisor must surface as an error, not a picker stuck on "loading…".
  const r = await controlFetch(path, { signal: AbortSignal.timeout(path.startsWith("/status") ? 1_500 : 5_000) })
  if (!r.ok) throw new Error(`${path}: HTTP ${r.status}`)
  return (await r.json()) as T
}

export async function postJSON<T>(path: string, body: unknown): Promise<T> {
  const r = await controlFetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  })
  const res = (await r.json()) as T & { error?: string }
  if (!r.ok || res.error) throw new Error(res.error ?? `HTTP ${r.status}`)
  return res
}

export const modelChangeQueue = new ModelChangeQueue()
const [queuedModel, setQueuedModelSignal] = createSignal<string>()
export const queuedModelName = queuedModel
export const setQueuedModel = (value: string | undefined) => setQueuedModelSignal(value)

// Supervisor readiness, cached so synchronous render and submit paths can read it.
// Without a control URL (plain config setups) the answer is always "loaded".
// The signal only changes when the answer does: a new object every poll re-ran every reader
// (the model list, the logo, the prompt) for nothing.
const [status, setStatus] = createSignal<Status | undefined>(undefined, { equals: (a, b) => sameStatus(a, b) })
export const lastStatus = status
const [importHint, setImportHint] = createSignal<string>()
export const pendingImportHint = importHint
export const clearImportHint = () => setImportHint(undefined)
const takeStatus = (value: Status | undefined) => {
  if (value?.import_hint) setImportHint(value.import_hint)
  setStatus(value)
}
export const setLastStatus = (value: Status | undefined) => {
  takeStatus(value)
  // Something was just started here (a switch, a download): follow it closely.
  poll.hurry()
}
export const benchRunning = () => !!status()?.bench_running

export function sameStatus(a: Status | undefined, b: Status | undefined) {
  return a === b || (a !== undefined && b !== undefined && JSON.stringify(a) === JSON.stringify(b))
}

export const POLL_FAST_MS = 1_000
export const POLL_STEADY_MIN_MS = 2_000
export const POLL_STEADY_MAX_MS = 8_000
export const POLL_FAIL_MAX_MS = 10_000

/** Something on the supervisor is changing, so the next answer is worth having soon. */
export function statusChanging(st: Status | undefined) {
  return st?.state === "loading" || st?.state === "downloading" || !!st?.bench_running || !!backgroundDownload(st)
}

/**
 * The wait before the next /status read: once a second while something changes, doubling from 2 s
 * to 8 s while nothing does (back to 2 s on any change), and backing off while the supervisor does
 * not answer.
 */
export function nextPollDelay(input: { previous: number; busy: boolean; changed: boolean; failures: number }) {
  if (input.busy) return POLL_FAST_MS
  if (input.failures > 0) return Math.min(POLL_FAIL_MAX_MS, POLL_STEADY_MIN_MS * 2 ** (input.failures - 1))
  if (input.changed) return POLL_STEADY_MIN_MS
  return Math.min(POLL_STEADY_MAX_MS, Math.max(POLL_STEADY_MIN_MS, input.previous * 2))
}

/**
 * This process's one /status reader: one request at a time, shared by every caller. One missed
 * read is a hiccup (a busy supervisor can take over 1.5 s); two in a row means it is gone.
 */
export function createStatusPoller(fetchStatus: () => Promise<Status> = () => getJSON<Status>("/status?hint=1")) {
  let inflight: Promise<Status | undefined> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = POLL_STEADY_MIN_MS
  let failures = 0
  let running = false
  const schedule = (ms: number) => {
    if (timer) clearTimeout(timer)
    timer = undefined
    if (!running) return
    timer = setTimeout(() => {
      timer = undefined
      void read()
    }, ms)
    timer.unref?.()
  }
  const read = (opts: { fresh?: boolean } = {}): Promise<Status | undefined> => {
    // Fresh: a read already on its way may have left before a change made here; wait for it and read again.
    if (opts.fresh && inflight) return inflight.then(() => read())
    inflight ??= fetchStatus()
      .then(
        (value) => {
          failures = 0
          const changed = !sameStatus(status(), value)
          takeStatus(value)
          delay = nextPollDelay({ previous: delay, busy: statusChanging(value) || !!queuedModel(), changed, failures })
          return value
        },
        () => {
          failures++
          if (failures >= 2) setStatus(undefined)
          delay = nextPollDelay({ previous: delay, busy: false, changed: false, failures })
          return status()
        },
      )
      .finally(() => {
        inflight = undefined
        schedule(delay)
      })
    return inflight
  }
  return {
    start() {
      if (running) return
      running = true
      void read()
    },
    read,
    hurry() {
      if (running && !inflight) schedule(POLL_FAST_MS)
    },
  }
}
const poll = createStatusPoller()

export function watchSupervisor() {
  if (!controlUrl()) return
  poll.start()
}

/** /status now, sharing a read already on its way (see `fresh`), and the shared cache updated. */
export function readSupervisor(opts: { fresh?: boolean } = {}) {
  return poll.read(opts)
}

export const modelChanging = () =>
  !!controlUrl() && (status()?.state === "loading" || status()?.state === "downloading")
export const modelLoaded = () => !controlUrl() || (!!status()?.current && status()?.state === "ready")
export const supervisorKnown = () => !controlUrl() || status() !== undefined

/** One line for the status row under the prompt; undefined when nothing needs saying. */
export function supervisorLine() {
  if (!controlUrl()) return undefined
  const st = status()
  if (!st) return "Model service not running"
  const queued = queuedModel()
  if (queued) return `Queued: ${queued}`
  if (st.state === "downloading") return `Downloading ${st.model ?? "model"}${st.pct != null ? ` ${Math.round(st.pct)}%` : "…"}`
  if (st.state === "loading") return `Loading ${st.model ?? "model"}…`
  if (st.state === "error") return `Model error: ${st.detail ?? "unknown"}`
  const dl = backgroundDownload(st)
  if (dl) return `Downloading ${dl.model} ${downloadProgress(dl)}${st.current ? " · you can keep working" : ""}`
  return undefined
}

export async function refreshSupervisor() {
  if (!controlUrl()) return
  await poll.read()
}

/** A model file name as people say it: "gemma-4-12b-it-UD-Q5_K_XL" -> "Gemma 4 12B (Q5)". */
export function modelName(id: string) {
  // Already a readable name (catalog display names have spaces): leave it alone.
  if (/\s/.test(id.trim())) return id
  const base = id.replace(/\.gguf$/i, "").split("/").pop() ?? id
  const quant = base.match(/[-_.](?:UD-)?I?Q(\d)(?:_[A-Z0-9]+)*$/i)
  const rest = quant ? base.slice(0, quant.index) : base
  const words = rest
    .split(/[-_ ]+/)
    // Active-parameter counts (A3B) are a detail; the total size is enough.
    .filter((w) => w && !/^(it|instruct|chat|ud|gguf|hf|a\d+(\.\d+)?b)$/i.test(w))
    .map((w) => w.replace(/^([A-Za-z]{2,})(\d[\d.]*)$/, "$1 $2"))
    .map((w) => (/^\d+(\.\d+)?[bm]$/i.test(w) ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
  return words.join(" ") + (quant ? ` (Q${quant[1]})` : "")
}

// The folder a /cd on the home screen is moving to, shown in the home header while it resolves.
const [pendingHomeDirectory, setPendingHomeDirectory] = createSignal<string>()
export { pendingHomeDirectory, setPendingHomeDirectory }
