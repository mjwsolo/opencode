import { describe, expect, test } from "bun:test"
import { isThinking, levelToApply, thinkingLevel } from "./thinking"

describe("Thinking setting on the phone", () => {
  test("each model uses its nearest level, as on the Mac", () => {
    expect(thinkingLevel("off", ["low", "medium", "high"])).toBeUndefined()
    expect(thinkingLevel("medium", ["low", "medium", "high"])).toBe("medium")
    expect(thinkingLevel("max", ["low", "high", "xhigh"])).toBe("xhigh")
    expect(thinkingLevel("medium", ["low", "high", "xhigh"])).toBe("high")
    expect(thinkingLevel("high", ["minimal", "low"])).toBe("low")
    expect(thinkingLevel("on", ["low", "medium"])).toBe("medium")
    expect(thinkingLevel("high", [])).toBeUndefined()
  })

  test("models with only on and off", () => {
    expect(thinkingLevel("off", ["none", "thinking"])).toBe("none")
    expect(thinkingLevel("low", ["none", "thinking"])).toBe("thinking")
  })

  test("a level is applied once per setting and model, so a hand-picked one stays", () => {
    expect(levelToApply(undefined, "m", ["low"])).toBeNull()
    expect(levelToApply("high", "m", ["low", "high"])).toEqual({ level: "high" })
    expect(levelToApply("high", "m", ["low", "high"])).toBeNull()
    expect(levelToApply("off", "m", ["low", "high"])).toEqual({ level: undefined })
    expect(levelToApply("off", "n", ["low", "high"])).toEqual({ level: undefined })
  })

  test("what counts as thinking", () => {
    expect(isThinking(undefined)).toBe(false)
    expect(isThinking("none")).toBe(false)
    expect(isThinking("low")).toBe(true)
    expect(isThinking("thinking")).toBe(true)
  })
})
