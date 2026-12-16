import { describe, expect, test } from "bun:test"
import { groupSection, groupState, pickerSections, type PickerGroup } from "./picker"

const g = (key: string, extra: Partial<PickerGroup> = {}): PickerGroup => ({
  key,
  display_name: key,
  current: false,
  recommended: false,
  ...extra,
})

describe("the phone's model list mirrors the Mac picker", () => {
  test("sections: On this Mac, Available, Community, in that order", () => {
    const sections = pickerSections([
      g("hf:a/pick", { section: "community", community: true }),
      g("qwen", { section: "official" }),
      g("gemma", { section: "official", installed_count: 1 }),
      g("file:local.gguf", { section: "community", community: true, installed_count: 1 }),
      g("muse", { section: "official" }),
    ])
    expect(sections.map((s) => s.title)).toEqual(["On this Mac", "Available", "Community"])
    // On disk: supported before community.
    expect(sections[0]!.groups.map((x) => x.key)).toEqual(["gemma", "file:local.gguf"])
    expect(sections[1]!.groups.map((x) => x.key)).toEqual(["qwen", "muse"])
    expect(sections[2]!.groups.map((x) => x.key)).toEqual(["hf:a/pick"])
  })

  test("a group without a section falls back to its community flag", () => {
    expect(groupSection(g("x", { community: true }))).toBe("Community")
    expect(groupSection(g("y"))).toBe("Available")
    expect(groupSection(g("z", { current: true, community: true }))).toBe("On this Mac")
  })

  test("row wording as on the Mac", () => {
    expect(groupState(g("a", { current: true, vision: "ready", recommended: true }))).toBe("(current) · Images · Recommended")
    expect(groupState(g("b", { downloading: true, pct: 41.6, vision: "download", vision_size_gb: 0.86 }))).toBe(
      "↓ 42% · Images +0.9 GB",
    )
    expect(groupState(g("c", { downloading: true }))).toBe("↓ …")
    expect(groupState(g("d", { community: true, installed_count: 2 }))).toBe("Community")
    expect(groupState(g("e", { community: true }))).toBe("")
  })
})
