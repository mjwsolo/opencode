import { describe, expect, test } from "bun:test"
import { countLabel, hfCategory, hfRowName, hfSections, type HfResult } from "./hf"

const row = (repo: string, status: HfResult["status"]): HfResult => ({
  repo,
  key: `hf:${repo}`,
  display_name: repo.split("/")[1]!,
  status,
  downloads: 0,
})

describe("Hugging Face search rows on the phone", () => {
  test("downloads read as people say them", () => {
    expect(countLabel(512)).toBe("512")
    expect(countLabel(34_400)).toBe("34K")
    expect(countLabel(1_240_000)).toBe("1.2M")
    expect(countLabel(18_000_000)).toBe("18M")
  })

  test("section names", () => {
    expect(hfCategory("verified")).toBe("In LocalCode's list")
    expect(hfCategory("community")).toBe("Community, not verified")
    expect(hfCategory("blocked")).toBe("Will not run here")
  })

  test("verified first, then community, then blocked, relevance order kept inside each", () => {
    const sections = hfSections([
      row("a/blocked-1", "blocked"),
      row("b/community-1", "community"),
      row("c/verified-1", "verified"),
      row("d/community-2", "community"),
      row("e/blocked-2", "blocked"),
    ])
    expect(sections.map((s) => s.title)).toEqual(["In LocalCode's list", "Community, not verified", "Will not run here"])
    expect(sections[1]!.results.map((r) => r.repo)).toEqual(["b/community-1", "d/community-2"])
    expect(sections[2]!.results.map((r) => r.repo)).toEqual(["a/blocked-1", "e/blocked-2"])
    expect(hfSections([])).toEqual([])
  })

  test("community rows name the repo, verified rows the catalog name", () => {
    expect(hfRowName({ ...row("bartowski/Foo-7B-GGUF", "community") })).toBe("bartowski/Foo-7B")
    expect(hfRowName({ ...row("org/x", "verified"), display_name: "Qwen 3.8" })).toBe("Qwen 3.8")
  })
})
