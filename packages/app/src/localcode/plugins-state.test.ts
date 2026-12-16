import { describe, expect, test } from "bun:test"
import { missingPermissions, pluginView, type Plugin } from "./plugins-state"

const base: Plugin = { key: "computer-use", name: "Computer use", summary: "s", installed: true, enabled: true, download_mb: 73 }

describe("Computer use on the phone", () => {
  test("not installed says the size and where it goes", () => {
    const view = pluginView({ ...base, installed: false, enabled: false })
    expect(view.state).toBe("not-installed")
    expect(view.text).toContain("73 MB")
  })

  test("installing and removing show progress", () => {
    expect(pluginView({ ...base, busy: true, progress: "Downloading 40%" }).text).toBe("Downloading 40%")
    expect(pluginView({ ...base, busy: true, phase: "remove" }).text).toBe("Removing…")
  })

  test("nobody signed in at the screen comes before permissions", () => {
    const detail = "Nobody is signed in at this Mac's screen. Computer use needs a signed-in session: sign in at the Mac, then try again."
    expect(pluginView({ ...base, session: "none", detail, permissions: null })).toEqual({ state: "no-session", text: detail })
  })

  test("permissions name what is missing; unknown counts as missing", () => {
    const p = { ...base, session: "self" as const, permissions: { accessibility: true, screen_recording: null } }
    expect(missingPermissions(p)).toEqual(["Screen Recording"])
    expect(pluginView(p).state).toBe("needs-permission")
    expect(pluginView(p).text).toContain("it needs Screen Recording")
    expect(pluginView({ ...p, permissions: { accessibility: false, screen_recording: false } }).text).toContain(
      "Accessibility and Screen Recording",
    )
  })

  test("off and ready", () => {
    expect(pluginView({ ...base, enabled: false }).state).toBe("off")
    expect(pluginView({ ...base, session: "self", permissions: { accessibility: true, screen_recording: true } }).state).toBe("ready")
  })
})
