import { describe, expect, test } from "bun:test"
import { loadedModel } from "./loaded"
import {
  createStatusPoller,
  FAIL_MAX_MS,
  FAST_MS,
  nextDelay,
  STEADY_MAX_MS,
  STEADY_MIN_MS,
  type PolledStatus,
} from "./status-poll"

describe("how long the status reader waits", () => {
  test("once a second while something changes", () => {
    expect(nextDelay({ previous: STEADY_MAX_MS, busy: true, changed: false, failures: 0 })).toBe(FAST_MS)
  })
  test("doubling up to the steady cap while nothing changes, back to the minimum on a change", () => {
    let d = STEADY_MIN_MS
    const seen: number[] = []
    for (let i = 0; i < 5; i++) seen.push((d = nextDelay({ previous: d, busy: false, changed: false, failures: 0 })))
    expect(seen).toEqual([4_000, 8_000, 10_000, 10_000, 10_000])
    expect(nextDelay({ previous: d, busy: false, changed: true, failures: 0 })).toBe(STEADY_MIN_MS)
  })
  test("backing off after failures", () => {
    const seen = [1, 2, 3, 4, 5].map((failures) => nextDelay({ previous: 0, busy: false, changed: false, failures }))
    expect(seen).toEqual([2_000, 4_000, 8_000, FAIL_MAX_MS, FAIL_MAX_MS])
  })
})

type Answer = PolledStatus & { current?: string }

function harness(answers: (Answer | Error)[]) {
  const timers: { run: () => void; ms: number; id: number }[] = []
  let nextId = 0
  let hidden = false
  let visible: (() => void) | undefined
  let calls = 0
  let open = 0
  let maxOpen = 0
  const pending: (() => void)[] = []
  const poller = createStatusPoller<PolledStatus & { current?: string }>({
    fetchStatus: () => {
      calls++
      open++
      maxOpen = Math.max(maxOpen, open)
      const answer = answers.shift() ?? answers.at(-1) ?? { state: "ready" }
      return new Promise((resolve, reject) =>
        pending.push(() => {
          open--
          answer instanceof Error ? reject(answer) : resolve(answer)
        }),
      )
    },
    hidden: () => hidden,
    onVisible: (run) => (visible = run),
    setTimer: (run, ms) => {
      const t = { run, ms, id: nextId++ }
      timers.push(t)
      return t.id
    },
    clearTimer: (id) => {
      const i = timers.findIndex((t) => t.id === id)
      if (i >= 0) timers.splice(i, 1)
    },
  })
  const settle = async () => {
    while (pending.length) pending.shift()!()
    for (let i = 0; i < 5; i++) await Promise.resolve()
  }
  return {
    poller,
    settle,
    fire: () => timers.shift()?.run(),
    timers,
    get calls() {
      return calls
    },
    get maxOpen() {
      return maxOpen
    },
    hide: (value: boolean) => (hidden = value),
    show: () => visible?.(),
  }
}

describe("the page's one status reader", () => {
  test("several screens share one request, never two at once", async () => {
    const h = harness([{ state: "ready", current: "a" }])
    const seen: string[] = []
    h.poller.watch({ next: () => seen.push("notice") })
    h.poller.watch({ next: () => seen.push("sheet") })
    void h.poller.refresh()
    void h.poller.refresh()
    expect(h.calls).toBe(1)
    await h.settle()
    expect(seen).toEqual(["notice", "sheet"])
    expect(h.maxOpen).toBe(1)
    expect(h.timers.length).toBe(1)
  })

  test("fast while loading, slower once steady, and every answer feeds the loaded model", async () => {
    const h = harness([{ state: "loading" }, { state: "ready", current: "m1" }, { state: "ready", current: "m1" }])
    h.poller.watch({})
    await h.settle()
    expect(h.timers[0]!.ms).toBe(FAST_MS)
    h.fire()
    await h.settle()
    expect(loadedModel()).toBe("m1")
    expect(h.timers[0]!.ms).toBe(STEADY_MIN_MS)
    h.fire()
    await h.settle()
    expect(h.timers[0]!.ms).toBe(STEADY_MIN_MS * 2)
  })

  test("a screen following a switch keeps it fast", async () => {
    const h = harness([{ state: "ready" }])
    let following = true
    h.poller.watch({ fast: () => following })
    await h.settle()
    expect(h.timers[0]!.ms).toBe(FAST_MS)
    following = false
    h.fire()
    await h.settle()
    expect(h.timers[0]!.ms).toBeGreaterThan(FAST_MS)
  })

  test("no reads while the page is hidden; one at once when it is shown again", async () => {
    const h = harness([{ state: "idle" }])
    h.poller.watch({})
    h.hide(true)
    await h.settle()
    expect(h.timers.length).toBe(0)
    h.hide(false)
    h.show()
    expect(h.calls).toBe(2)
  })

  test("failures are counted for the offline notice and back off", async () => {
    const h = harness([new Error("x"), new Error("x")])
    const fails: number[] = []
    h.poller.watch({ fail: (n) => fails.push(n) })
    await h.settle()
    h.fire()
    await h.settle()
    expect(fails).toEqual([1, 2])
    expect(h.timers[0]!.ms).toBe(4_000)
  })

  test("no reads once nobody watches", async () => {
    const h = harness([{ state: "idle" }])
    const stop = h.poller.watch({})
    await h.settle()
    stop()
    expect(h.timers.length).toBe(0)
  })

  test("a fresh read after an action does not reuse the read already on its way", async () => {
    const h = harness([{ state: "ready", current: "old" }, { state: "loading" }])
    void h.poller.refresh()
    const fresh = h.poller.refresh({ fresh: true })
    await h.settle()
    await h.settle()
    expect(h.calls).toBe(2)
    expect((await fresh).state).toBe("loading")
  })
})
