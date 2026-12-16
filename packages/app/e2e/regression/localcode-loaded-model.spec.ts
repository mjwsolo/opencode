import { expect, test } from "@playwright/test"
import { openSession } from "../utils/workspace"
import type { MockServerConfig } from "../utils/mock-server"

// LocalCode runs one model at a time. After a switch (from the phone's model sheet, the Mac or another window) the
// runtime still lists the model from before, so the phone must follow the model the Mac reports as loaded: the chip,
// the thinking control and the model id a new message sends.
const OLD = "Qwen4-9B-v3-Q4_K_M"
const NEW = "Qwen3.8-27B-UD-IQ2_XXS"
const variants = { none: {}, thinking: {} }
const localcode = (...ids: string[]) => ({
  all: [
    {
      id: "localcode",
      name: "LocalCode",
      models: Object.fromEntries(ids.map((id) => [id, { id, name: id, variants, limit: { context: 65_536 } }])),
    },
  ],
  connected: ["localcode"],
  default: { providerID: "localcode", modelID: ids.at(-1)! },
})

test("after a model switch on the Mac the phone shows, offers thinking for and sends the loaded model", async ({
  page,
}) => {
  let status = { state: "ready", current: OLD }
  // The runtime's list, as the page last read it: before the switch only the old alias; after it both (it keeps every
  // alias it served). The page must reload the list itself: no model.updated event is sent here.
  let catalog = localcode(OLD)
  const prompts: Parameters<NonNullable<MockServerConfig["onPrompt"]>>[0]["body"][] = []

  // Every session write (model switch, prompt), to check which model id the phone sends.
  const writes: string[] = []
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/session"))
      writes.push(`${new URL(request.url()).pathname} ${request.postData() ?? ""}`)
  })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.route(/\/localcode\/status(\?|$)/, (route) =>
    route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(status) }),
  )

  const view = await openSession(page, {
    name: "LocalCodeSwitch",
    provider: () => catalog,
    sessions: [{ id: "ses_localcode_switch", title: "LocalCode switch", agent: "build", model: { providerID: "localcode", id: OLD } }],
    onPrompt: (input) => void prompts.push(input.body),
  })

  const chip = page.locator('[data-action="composer-model"]')
  // The thinking control: Off (the model's default) or one of its variants.
  const thinking = page.locator("button").filter({ hasText: /^(Off|none|thinking)$/ })
  await expect(chip).toContainText(OLD.slice(0, 8))
  await expect(thinking).toHaveCount(1)

  // The switch: the Mac now serves NEW, and the runtime lists both aliases.
  status = { state: "ready", current: NEW }
  catalog = localcode(OLD, NEW)

  await expect(chip).toContainText(NEW.slice(0, 8), { timeout: 20_000 })
  await expect(chip).not.toContainText(OLD.slice(0, 8))
  // The thinking control is still there: the loaded model is in the list, with its own variants.
  await expect(thinking).toHaveCount(1)

  await view.editor.fill("hello")
  await view.editor.press("Enter")
  await expect.poll(() => prompts.length).toBe(1)
  const sent = writes.join("\n")
  expect(sent).toContain(NEW)
  expect(sent).not.toContain(OLD)
})
