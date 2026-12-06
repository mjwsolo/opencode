import { expect, test } from "bun:test"
import { visionLabel } from "../src/component/dialog-localcode-model"

test("the picker says what each model reads and what image support still costs to download", () => {
  expect(visionLabel({ vision: "ready", vision_size_gb: 0.64 })).toBe("Text & Images")
  expect(visionLabel({ vision: "included", vision_size_gb: 0 })).toBe("Text & Images")
  expect(visionLabel({ vision: "download", vision_size_gb: 1.2 })).toBe("Text & Images +1.2 GB")
  expect(visionLabel({ vision: "none", vision_size_gb: 0 })).toBe("Text")
})
