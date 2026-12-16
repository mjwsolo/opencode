import { describe, expect, test } from "bun:test"
import { countLabel, hfDescription, hfRowName, hfTag, type HfResult } from "./hf"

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

  test("tags and second line, as on the Mac", () => {
    expect(hfTag("verified")).toBe("Verified")
    expect(hfTag("community")).toBe("")
    expect(hfTag("blocked")).toBe("Unsupported")
    expect(hfDescription({ ...row("a/b", "community"), params: "7B", downloads: 1_240_000 })).toBe("7B · ↓ 1.2M")
    expect(hfDescription({ ...row("a/b", "community"), params: "", downloads: 0 })).toBe("")
  })

  test("community rows name the repo, verified rows the catalog name", () => {
    expect(hfRowName({ ...row("bartowski/Foo-7B-GGUF", "community") })).toBe("bartowski/Foo-7B")
    expect(hfRowName({ ...row("org/x", "verified"), display_name: "Qwen 3.8" })).toBe("Qwen 3.8")
  })
})
