import { expect, test } from "bun:test"
import { marketState } from "../src/component/localcode-marketplace"

test("marketplace rows say installed, what is missing, or the download size", () => {
  expect(marketState({ installed: true, runtime_ok: true, runtime: "node", size_mb: 0.2 })).toBe("Installed")
  expect(marketState({ installed: false, runtime_ok: false, runtime: "python", size_mb: 1 })).toBe("needs uv")
  expect(marketState({ installed: false, runtime_ok: true, runtime: "node", size_mb: 150.1 })).toBe("150 MB")
  expect(marketState({ installed: false, runtime_ok: true, runtime: "node", size_mb: 0.11 })).toBe("<1 MB")
  expect(marketState({ installed: false, runtime_ok: true, runtime: "python", size_mb: 1, tools: 14 })).toBe("1 MB · 14 tools")
})
