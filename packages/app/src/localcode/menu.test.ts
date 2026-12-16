import { expect, test } from "bun:test"
import { MAC_MENU, macOnlyNotice, PHONE_MENU, PHONE_ONLY } from "./menu"

// The Mac's / menu (packages/tui/src/util/localcode-menu.ts with LocalCode's patches) minus /exit and /remote.
const MAC = ["bench", "cd", "compact", "export", "mcps", "models", "new", "permissions", "plugins", "rename", "resume", "server", "settings", "skills"]

test("the phone offers every Mac command that can work remotely", () => {
  expect([...MAC_MENU].sort()).toEqual(MAC)
  for (const name of MAC) expect(PHONE_MENU.has(name)).toBe(true)
  for (const name of PHONE_ONLY) expect(PHONE_MENU.has(name)).toBe(true)
})

test("Mac-only commands say so on the phone", () => {
  for (const name of ["exit", "quit", "q", "remote", "speak", "say", "terminal"]) {
    expect(macOnlyNotice(name)).toBeString()
    expect(PHONE_MENU.has(name)).toBe(false)
  }
  expect(macOnlyNotice("models")).toBeUndefined()
  expect(macOnlyNotice("toString")).toBeUndefined()
})

test("no em dashes in the phone's messages", () => {
  for (const name of ["exit", "remote", "speak", "terminal", "restart", "themes"]) expect(macOnlyNotice(name)).not.toContain("\u2014")
})
