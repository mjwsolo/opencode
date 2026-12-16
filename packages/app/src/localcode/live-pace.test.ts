import { describe, expect, test } from "bun:test"
import { MAX_GAP_MS, MIN_GAP_MS, nextDelay, RETRY_MS, TARGET_MS } from "./live-pace"

describe("Live view pace", () => {
  test("about three frames a second on a quick link", () => {
    expect(nextDelay({ elapsedMs: 50, ok: true })).toBe(TARGET_MS - 50)
    expect(nextDelay({ elapsedMs: 300, ok: true })).toBe(150)
    expect(nextDelay({ elapsedMs: 0, ok: true })).toBe(TARGET_MS)
  })

  test("slows down when frames are slow, within limits", () => {
    expect(nextDelay({ elapsedMs: 1_000, ok: true })).toBe(500)
    expect(nextDelay({ elapsedMs: 10_000, ok: true })).toBe(MAX_GAP_MS)
    expect(nextDelay({ elapsedMs: TARGET_MS - 10, ok: true })).toBeGreaterThanOrEqual(MIN_GAP_MS)
  })

  test("waits after a failure", () => {
    expect(nextDelay({ elapsedMs: 10, ok: false })).toBe(RETRY_MS)
  })
})
