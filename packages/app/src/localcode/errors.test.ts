import { describe, expect, test } from "bun:test"
import { friendlyError, httpError, MAC_OFFLINE, modelNotice, NOT_ANSWERING, TOO_OLD, UNREACHABLE } from "./errors"

describe("errors on the phone say what happened and what to do", () => {
  test("the Mac's short phrases become plain sentences", () => {
    expect(friendlyError("a model switch is already in progress")).toBe(
      "Another model is loading right now. Wait for it to finish, then try again.",
    )
    expect(friendlyError("A request is active or server activity cannot be verified. Cancel it or wait before switching models.")).toContain(
      "A reply is still running",
    )
    expect(friendlyError("no model loaded")).toBe("No model is loaded. Pick one in Models first.")
    expect(friendlyError("unknown group hf:a/b")).toContain("open Models again")
  })

  test("raw network failures never reach the screen", () => {
    expect(friendlyError("connect ECONNREFUSED 127.0.0.1:8080")).toBe(UNREACHABLE)
    expect(friendlyError("TypeError: Failed to fetch")).toBe(UNREACHABLE)
    expect(friendlyError("KeyError: 'x'")).toBe("Something went wrong on your Mac (KeyError). Try again.")
    expect(friendlyError("")).toBe("Something went wrong on your Mac. Try again.")
  })

  test("log file pointers are dropped on the phone", () => {
    expect(
      friendlyError("Model server crashed (SIGKILL). Open /server to restart or choose another model. See server.log for diagnostics."),
    ).toBe("Model server crashed (SIGKILL). Open /server to restart or choose another model.")
    expect(friendlyError("llama-server failed to load the model (see server.log in the localcode-agent run dir)")).toBe(
      "The model could not load. Try again, or pick another model or a smaller version.",
    )
    expect(friendlyError("Model operation failed. Refresh /server and retry; see supervisor.log.")).toBe(
      "Model operation failed. Refresh /server and retry.",
    )
  })

  test("messages that are already plain pass through", () => {
    const memory = "Not enough memory on this Mac to load Gemma 4. Close other apps or pick a smaller version, then try again."
    expect(friendlyError(memory)).toBe(memory)
  })

  test("HTTP statuses from the proxy", () => {
    expect(httpError(404)).toBe(TOO_OLD)
    expect(httpError(502)).toBe(NOT_ANSWERING)
    expect(httpError(401)).toContain("allow it again from LocalCode on your Mac")
    expect(httpError(500)).toContain("error 500")
  })

  test("the chat notice follows the model's state", () => {
    expect(modelNotice({ state: "ready", current: "m" })).toBeUndefined()
    expect(modelNotice(undefined)).toBeUndefined()
    expect(modelNotice(undefined, { unreachable: true })).toEqual({ tone: "danger", text: MAC_OFFLINE })
    expect(MAC_OFFLINE).toBe("Your Mac is offline or LocalCode isn't running. The chat will continue when it's back.")
    expect(modelNotice({ state: "idle" })).toEqual({
      tone: "danger",
      text: "No model is loaded on your Mac. Pick one to start chatting.",
      action: "models",
    })
    expect(modelNotice({ state: "loading", model: "Gemma" }, { since: 1000, now: 13_400 })?.text).toBe(
      "Loading Gemma into memory… 12 s",
    )
    expect(modelNotice({ state: "downloading", model: "Gemma", pct: 41.6 })?.text).toBe("Downloading Gemma, 42%")
    expect(modelNotice({ state: "error", model: "Gemma", detail: "a model switch is already in progress" })).toEqual({
      tone: "danger",
      text: "Another model is loading right now. Wait for it to finish, then try again.",
      action: "models",
    })
    expect(modelNotice({ state: "stopped" })?.action).toBe("server")
    expect(modelNotice({ state: "ready", bench_running: true })?.text).toContain("benchmark")
    // A download in the background stays in sight above the composer, and a paused one is not forgotten.
    const dl = { key: "qwen", filename: "q.gguf", model: "q", display_name: "Qwen", pct: 30, left_gb: 3.9 }
    expect(modelNotice({ state: "ready", downloads: [{ ...dl, state: "downloading", running: true }] })).toEqual({
      tone: "info",
      text: "Qwen: Downloading 30% · 3.9 GB left",
      action: "models",
    })
    expect(modelNotice({ state: "ready", downloads: [{ ...dl, state: "paused" }] })).toBeUndefined()
    expect(modelNotice({ state: "idle", downloads: [{ ...dl, state: "downloading", running: true }] })?.text).toBe(
      "No model is loaded yet. Qwen: Downloading 30% · 3.9 GB left",
    )
    expect(modelNotice({ state: "idle", downloads: [{ ...dl, state: "paused" }] })?.text).toBe(
      "No model is loaded on your Mac. Qwen: Paused at 30%. Resume it in Models, or pick another.",
    )
  })
})
