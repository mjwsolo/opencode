import { describe, expect, test } from "bun:test"
import { catalogBehind, followLoaded, loadedFrom, loadedModel, noteStatus } from "./loaded"

const OLD = "Qwen4-9B-v3-Q4_K_M"
const NEW = "Qwen3.8-27B-UD-IQ2_XXS"
const local = (modelID: string, variant?: string) => ({ providerID: "localcode", modelID, ...(variant && { variant }) })
// The runtime keeps every alias it has served listed, so both stay in the list after a switch.
const listedBoth = (key: { providerID: string; modelID: string }) =>
  key.providerID === "other" || (key.providerID === "localcode" && (key.modelID === OLD || key.modelID === NEW))
const listedOld = (key: { providerID: string; modelID: string }) => key.providerID === "localcode" && key.modelID === OLD

describe("the composer follows the Mac's loaded model", () => {
  test("after a switch the model before it is replaced by the loaded one, though both are listed", () => {
    expect(followLoaded(local(OLD), NEW, listedBoth)).toEqual(local(NEW))
  })

  test("the loaded model keeps its own selection, thinking variant included", () => {
    const picked = local(NEW, "thinking")
    expect(followLoaded(picked, NEW, listedBoth)).toBe(picked)
  })

  test("nothing chosen, or a dangling id that fell through: the loaded model", () => {
    expect(followLoaded(undefined, NEW, listedBoth)).toEqual(local(NEW))
  })

  test("until the page's list offers the loaded model, the pick stays (the list is reloaded meanwhile)", () => {
    expect(followLoaded(local(OLD), NEW, listedOld)).toEqual(local(OLD))
    expect(catalogBehind(NEW, listedOld)).toBe(true)
    expect(catalogBehind(NEW, listedBoth)).toBe(false)
    expect(catalogBehind(undefined, listedOld)).toBe(false)
  })

  test("an unknown loaded model changes nothing (not behind LocalCode, or status not read yet)", () => {
    const picked = local(OLD)
    expect(followLoaded(picked, undefined, listedBoth)).toBe(picked)
    expect(followLoaded(undefined, undefined, listedBoth)).toBeUndefined()
  })

  test("a model from another provider is the user's choice and is kept", () => {
    const picked = { providerID: "other", modelID: "x" }
    expect(followLoaded(picked, NEW, listedBoth)).toBe(picked)
  })
})

describe("the loaded model from /localcode/status", () => {
  test("a ready model is the loaded one", () => {
    expect(loadedFrom({ state: "ready", current: NEW }, OLD)).toBe(NEW)
  })

  test("while a switch loads or downloads, the model answering is still the one before", () => {
    expect(loadedFrom({ state: "loading", current: NEW }, OLD)).toBe(OLD)
    expect(loadedFrom({ state: "downloading", current: OLD }, OLD)).toBe(OLD)
  })

  test("a failed read says nothing; no model or a failed load is none", () => {
    expect(loadedFrom(undefined, OLD)).toBe(OLD)
    expect(loadedFrom({ state: "idle", current: null }, OLD)).toBeUndefined()
    expect(loadedFrom({ state: "error", current: null }, OLD)).toBeUndefined()
    expect(loadedFrom({ state: "stopped" }, OLD)).toBeUndefined()
  })

  test("every status read updates the shared signal the selection reads", () => {
    noteStatus({ state: "ready", current: OLD })
    expect(loadedModel()).toBe(OLD)
    noteStatus({ state: "loading", current: NEW })
    expect(loadedModel()).toBe(OLD)
    noteStatus({ state: "ready", current: NEW })
    expect(loadedModel()).toBe(NEW)
  })
})
