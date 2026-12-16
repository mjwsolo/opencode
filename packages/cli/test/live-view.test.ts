import { describe, expect, test } from "bun:test"
import { chmodSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { LiveView } from "../src/services/live-view"

describe("Live view frames", () => {
  test("requests while a capture runs share it, and a fresh frame is served again", async () => {
    let clock = 1_000
    let calls = 0
    let release!: () => void
    const frames = LiveView.frames({
      now: () => clock,
      capture: () =>
        new Promise((resolve) => {
          calls++
          release = () => resolve({ jpeg: Buffer.from([calls]) })
        }),
    })
    const a = frames()
    const b = frames()
    expect(a).toBe(b)
    release()
    expect(await a).toEqual({ jpeg: Buffer.from([1]) })
    clock += LiveView.MIN_INTERVAL_MS - 1
    expect(await frames()).toEqual({ jpeg: Buffer.from([1]) })
    expect(calls).toBe(1)
    clock += 1
    const next = frames()
    release()
    expect(await next).toEqual({ jpeg: Buffer.from([2]) })
    expect(calls).toBe(2)
  })

  test("a capture that throws reads as a plain-English error", async () => {
    const frames = LiveView.frames({ capture: () => Promise.reject(new Error("boom")) })
    expect(await frames()).toEqual({ error: LiveView.FAILED })
  })

  test("driver output maps to what the owner can do", () => {
    expect(LiveView.captureError("Cua Driver daemon is not running on /x.sock.")).toBe(LiveView.NOT_RUNNING)
    expect(LiveView.captureError("Screen Recording permission not granted")).toBe(LiveView.NO_PERMISSION)
    expect(LiveView.captureError("something else")).toBe(LiveView.FAILED)
  })

  test("LocalCode's secrets never reach the driver", () => {
    const env = LiveView.driverEnv({ PATH: "/bin", LOCALCODE_CONTROL_TOKEN: "t", OPENCODE_SERVER_PASSWORD: "p", LOCALCODE_RAM: "64" })
    expect(env.PATH).toBe("/bin")
    expect(env.LOCALCODE_RAM).toBe("64")
    expect(env.LOCALCODE_CONTROL_TOKEN).toBeUndefined()
    expect(env.OPENCODE_SERVER_PASSWORD).toBeUndefined()
    expect(env.DO_NOT_TRACK).toBe("1")
  })

  test("without Computer use installed it says so; a frame is deleted once read", async () => {
    const runDir = mkdtempSync(path.join(os.tmpdir(), "live-view-test-"))
    expect(await LiveView.capture({ runDir, driver: path.join(runDir, "missing") })).toEqual({ error: LiveView.NOT_INSTALLED })

    // A stand-in driver that writes a PNG where it is asked, as `cua-driver call get_desktop_state` does.
    const driver = path.join(runDir, "fake-driver")
    writeFileSync(
      driver,
      `#!/bin/sh\nout=$(printf '%s' "$3" | sed -E 's/.*"screenshot_out_file":"([^"]+)".*/\\1/')\n/usr/bin/sips -s format png /System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns --out "$out" >/dev/null 2>&1\n`,
    )
    chmodSync(driver, 0o755)
    const frame = await LiveView.capture({ runDir, driver })
    if ("error" in frame) throw new Error(frame.error)
    expect(frame.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    expect(readdirSync(runDir).filter((name) => name.startsWith("live-"))).toEqual([])
  })

  test("a driver that writes the JPEG itself is asked once per frame, with no PNG and no sips", async () => {
    const runDir = mkdtempSync(path.join(os.tmpdir(), "live-view-test-"))
    const calls = path.join(runDir, "calls")
    // A stand-in that writes a JPEG when asked for one, and records what it was asked.
    const driver = path.join(runDir, "jpeg-driver")
    writeFileSync(
      driver,
      `#!/bin/sh\nprintf '%s\\n' "$3" >> "${calls}"\nout=$(printf '%s' "$3" | sed -E 's/.*"screenshot_out_file":"([^"]+)".*/\\1/')\ncase "$3" in *'"screenshot_format":"jpeg"'*) /usr/bin/sips -s format jpeg /System/Library/CoreServices/CoreTypes.bundle/Contents/Resources/GenericDocumentIcon.icns --out "$out" >/dev/null 2>&1;; esac\n`,
    )
    chmodSync(driver, 0o755)
    const frame = await LiveView.capture({ runDir, driver })
    if ("error" in frame) throw new Error(frame.error)
    expect(frame.jpeg.subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]))
    const asked = readFileSync(calls, "utf8").trim().split("\n")
    expect(asked).toHaveLength(1)
    expect(JSON.parse(asked[0]!)).toMatchObject({ screenshot_format: "jpeg", include_accessibility_tree: false })
    expect(readdirSync(runDir).filter((name) => name.startsWith("live-"))).toEqual([])
  })
})
