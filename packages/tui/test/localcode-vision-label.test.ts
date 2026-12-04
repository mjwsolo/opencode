import { expect, test } from "bun:test"
import { visionLabel } from "../src/component/dialog-localcode-model"

test("vision tag names image support only, and the extra download when the vision file is missing", () => {
  expect(visionLabel({ vision: "ready", vision_size_gb: 0.64 })).toBe("images")
  expect(visionLabel({ vision: "included", vision_size_gb: 0 })).toBe("images")
  expect(visionLabel({ vision: "download", vision_size_gb: 1.2 })).toBe("images +1.2 GB")
  expect(visionLabel({ vision: "none", vision_size_gb: 0 })).toBe("")
})
