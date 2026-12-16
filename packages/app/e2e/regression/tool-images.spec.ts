import { expect, test } from "@playwright/test"
import { assistantID, setupTimeline, userID } from "../utils/timeline"

// An 8x6 PNG, standing in for a computer-use screenshot.
const screenshot =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAgAAAAGCAIAAABxZ0isAAAAEUlEQVR4nGM4oaGBFTEMpAQAgPc0gUXKIv0AAAAASUVORK5CYII="

// The web app keeps tool-result file bytes out of its store, so a screenshot must be read back for its thumbnail,
// in the default timeline as in the New timeline, with the call's group closed and open.
for (const newTimeline of [false, true]) {
  test(`shows a tool's screenshot on a phone (${newTimeline ? "new" : "default"} timeline)`, async ({ page }) => {
    const reads: string[] = []
    const fileReads: string[] = []
    await setupTimeline(page, {
      viewport: { width: 390, height: 844 },
      settings: { newTimeline },
      onMessage: (input) => reads.push(input.messageID),
      onToolFile: (input) => fileReads.push(`${input.messageID}/${input.callID}/${input.index}`),
      sessionMessages: [
        { id: userID, type: "user", text: "Take a screenshot", time: { created: 1700000000000 } },
        {
          id: assistantID,
          type: "assistant",
          agent: "build",
          model: { providerID: "opencode", id: "claude-opus-4-6" },
          time: { created: 1700000001000, completed: 1700000003000 },
          finish: "stop",
          content: [
            {
              type: "tool",
              id: "call_screenshot",
              name: "computer_get_desktop_state",
              executed: true,
              state: {
                status: "completed",
                input: {},
                content: [
                  { type: "file", mime: "image/png", uri: screenshot },
                  { type: "text", text: "desktop screenshot 8x6 px" },
                ],
              },
              time: { created: 1700000001000, ran: 1700000001000, completed: 1700000002000 },
            },
            { type: "text", text: "Here is your desktop." },
          ],
        },
      ],
    })

    const group = page.locator('[data-component="collapsed-tool-group"]')
    const thumbnail = group.locator('[data-component="tool-images"] img')
    await expect(thumbnail).toHaveCount(1)
    await expect(thumbnail).toHaveAttribute("src", screenshot)
    await expect.poll(() => thumbnail.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(8)

    await group
      .getByRole("button", { name: /computer_get_desktop_state/ })
      .first()
      .click()
    await expect(
      group.locator('[data-timeline-part-id="call_screenshot"] [data-component="tool-images"] img'),
    ).toHaveAttribute("src", screenshot)
    // The thumbnail reads that one file, once (the open call reuses it), never the whole message.
    expect(fileReads).toEqual([`${assistantID}/call_screenshot/0`])
    expect(reads.filter((id) => id === assistantID)).toHaveLength(0)
  })
}
