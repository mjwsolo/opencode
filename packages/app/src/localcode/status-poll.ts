// One reader of the Mac's /localcode/status for the whole page. The composer notice, the models sheet and the image
// offer all used to poll it on their own timers (1 Hz with no overlap guard, forever while no model was loaded), each
// read making the Mac's model manager open its server log. Now: one request at a time, nothing while the page is
// hidden, once a second only while something is changing (a load, a download, a benchmark, a switch being followed),
// and slower and slower while nothing changes. Every answer goes through noteStatus, so the composer keeps following
// the loaded model (loaded.ts).
import { friendlyError, httpError, UNREACHABLE } from "./errors"
import { noteStatus } from "./loaded"

export const FAST_MS = 1_000
export const STEADY_MIN_MS = 2_000
export const STEADY_MAX_MS = 10_000
export const FAIL_MAX_MS = 15_000
/** A sleeping Mac never answers; give up on a read after this long instead of hanging. */
export const READ_TIMEOUT_MS = 5_000

export type PolledStatus = {
  state?: string
  bench_running?: boolean
  download?: { state?: string } | null
  downloads?: { running?: boolean }[]
}

/** Something on the Mac is changing, so the next answer is worth having soon. */
export function changing(st: PolledStatus | undefined) {
  if (!st) return false
  return (
    st.state === "loading" ||
    st.state === "downloading" ||
    st.state === "stopping" ||
    !!st.bench_running ||
    st.download?.state === "downloading" ||
    !!st.downloads?.some((d) => d.running)
  )
}

/**
 * The wait before the next read. Fast while something changes or a screen asks for it; after a failure, backing off
 * (2, 4, 8, 15 s); while nothing changes, doubling from 2 s up to 10 s; back to 2 s whenever the answer changes.
 */
export function nextDelay(input: { previous: number; busy: boolean; changed: boolean; failures: number }) {
  if (input.busy) return FAST_MS
  if (input.failures > 0) return Math.min(FAIL_MAX_MS, STEADY_MIN_MS * 2 ** (input.failures - 1))
  if (input.changed) return STEADY_MIN_MS
  return Math.min(STEADY_MAX_MS, Math.max(STEADY_MIN_MS, input.previous * 2))
}

export type Watcher<T> = {
  next?: (st: T) => void
  /** `failures` is how many reads in a row got no answer. */
  fail?: (failures: number) => void
  /** True while this screen wants an answer every second (following a switch it started, for example). */
  fast?: () => boolean
}

type Deps<T> = {
  fetchStatus: (signal: AbortSignal) => Promise<T>
  hidden: () => boolean
  onVisible: (run: () => void) => void
  setTimer: (run: () => void, ms: number) => unknown
  clearTimer: (timer: unknown) => void
}

export function createStatusPoller<T extends PolledStatus>(deps: Deps<T>) {
  const watchers = new Set<Watcher<T>>()
  let inflight: Promise<T> | undefined
  let timer: unknown
  let delay = STEADY_MIN_MS
  let failures = 0
  let lastKey: string | undefined
  let last: T | undefined

  const schedule = (ms: number) => {
    if (timer !== undefined) deps.clearTimer(timer)
    timer = undefined
    // Nobody is watching, or nobody can see the page: no reads until that changes.
    if (watchers.size === 0 || deps.hidden()) return
    timer = deps.setTimer(() => {
      timer = undefined
      void read().catch(() => {})
    }, ms)
  }

  function read(): Promise<T> {
    if (inflight) return inflight
    const controller = new AbortController()
    const abort = setTimeout(() => controller.abort(), READ_TIMEOUT_MS)
    const run = deps
      .fetchStatus(controller.signal)
      .then(
        (st) => {
          failures = 0
          last = st
          const key = JSON.stringify(st)
          const changed = key !== lastKey
          lastKey = key
          noteStatus(st)
          for (const w of [...watchers]) w.next?.(st)
          const busy = changing(st) || [...watchers].some((w) => w.fast?.())
          delay = nextDelay({ previous: delay, busy, changed, failures })
          return st
        },
        (cause) => {
          failures++
          for (const w of [...watchers]) w.fail?.(failures)
          const busy = [...watchers].some((w) => w.fast?.())
          delay = nextDelay({ previous: delay, busy, changed: false, failures })
          throw cause
        },
      )
      .finally(() => {
        clearTimeout(abort)
        inflight = undefined
        schedule(delay)
      })
    inflight = run
    return run
  }

  deps.onVisible(() => {
    // Back on screen: read now rather than wait out a long steady interval.
    if (watchers.size > 0 && !inflight) {
      delay = STEADY_MIN_MS
      void read().catch(() => {})
    }
  })

  return {
    /** The last answer, if any. */
    last: () => last,
    /**
     * Reads now, sharing a read already on its way. `fresh` waits for that one and reads again, for a screen that
     * just changed something and must not take an answer from before its change.
     */
    refresh(opts: { fresh?: boolean } = {}): Promise<T> {
      if (opts.fresh && inflight) return inflight.catch(() => undefined).then(() => read())
      return read()
    },
    /** Starts following; returns the function that stops. The first watcher starts the reads. */
    watch(w: Watcher<T>): () => void {
      watchers.add(w)
      if (watchers.size === 1 && !inflight && timer === undefined) {
        delay = STEADY_MIN_MS
        void read().catch(() => {})
      } else if (w.fast?.()) schedule(FAST_MS)
      return () => {
        watchers.delete(w)
        if (watchers.size === 0) schedule(0)
      }
    },
    /** A screen started something (a switch, a download): read again soon and keep reading fast while it is busy. */
    hurry() {
      if (!inflight) schedule(FAST_MS)
    },
  }
}

type Browser = PolledStatus & Record<string, unknown>

/** The page's one /localcode/status reader. */
export const statusPoller = createStatusPoller<Browser>({
  // Failures read as what happened (errors.ts), as every other LocalCode screen says them.
  fetchStatus: async (signal) => {
    let res: Response
    try {
      res = await fetch("/localcode/status", { credentials: "same-origin", cache: "no-store", signal })
    } catch {
      throw new Error(UNREACHABLE)
    }
    const data = (await res.json().catch(() => undefined)) as (Browser & { error?: string }) | undefined
    if (!res.ok || data === undefined) throw new Error(data?.error ? friendlyError(data.error) : httpError(res.status))
    return data
  },
  hidden: () => typeof document !== "undefined" && document.visibilityState === "hidden",
  onVisible: (run) => {
    if (typeof document === "undefined") return
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") run()
    })
  },
  setTimer: (run, ms) => setTimeout(run, ms),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
})
