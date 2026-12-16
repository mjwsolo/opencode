import { createEffect, createRoot } from "solid-js"
import { expect, test } from "bun:test"
import {
  createStatusPoller,
  lastStatus,
  nextPollDelay,
  POLL_FAST_MS,
  POLL_STEADY_MAX_MS,
  POLL_STEADY_MIN_MS,
  sameStatus,
  type Status,
} from "../../src/util/localcode"

test("fast while something changes, doubling to the cap while nothing does, back off on failures", () => {
  expect(nextPollDelay({ previous: POLL_STEADY_MAX_MS, busy: true, changed: false, failures: 0 })).toBe(POLL_FAST_MS)
  let d = POLL_STEADY_MIN_MS
  const seen: number[] = []
  for (let i = 0; i < 4; i++) seen.push((d = nextPollDelay({ previous: d, busy: false, changed: false, failures: 0 })))
  expect(seen).toEqual([4_000, 8_000, 8_000, 8_000])
  expect(nextPollDelay({ previous: d, busy: false, changed: true, failures: 0 })).toBe(POLL_STEADY_MIN_MS)
  expect(nextPollDelay({ previous: 0, busy: false, changed: false, failures: 3 })).toBe(8_000)
})

test("equal answers are one status", () => {
  expect(sameStatus({ state: "ready", current: "a" }, { state: "ready", current: "a" })).toBe(true)
  expect(sameStatus({ state: "ready", current: "a" }, { state: "ready", current: "b" })).toBe(false)
})

test("one request at a time, readers re-run only on a change, one failed read keeps the last answer", async () => {
  const answers: (Status | Error)[] = [
    { state: "ready", current: "a" },
    { state: "ready", current: "a" },
    new Error("slow"),
    new Error("gone"),
  ]
  let calls = 0
  const poller = createStatusPoller(async () => {
    calls++
    const next = answers.shift()!
    if (next instanceof Error) throw next
    return next
  })
  let runs = 0
  const dispose = createRoot((dispose) => {
    createEffect(() => {
      lastStatus()
      runs++
    })
    return dispose
  })
  const before = runs
  await Promise.all([poller.read(), poller.read(), poller.read()])
  expect(calls).toBe(1)
  await poller.read()
  expect(calls).toBe(2)
  // The second, equal answer did not notify readers.
  expect(runs - before).toBe(1)
  await poller.read()
  expect(lastStatus()?.current).toBe("a")
  await poller.read()
  expect(lastStatus()).toBeUndefined()
  dispose()
})
