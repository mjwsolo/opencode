import { expect, test } from "bun:test"
import { visionLabel } from "../src/component/dialog-localcode-model"

test("the picker says which models read images and what vision still costs to download", () => {
  expect(visionLabel({ vision: "ready", vision_size_gb: 0.64 })).toBe("Images")
  expect(visionLabel({ vision: "download", vision_size_gb: 1.2 })).toBe("Images +1.2 GB")
  expect(visionLabel({ vision: "none", vision_size_gb: 0 })).toBe("Text only")
})
