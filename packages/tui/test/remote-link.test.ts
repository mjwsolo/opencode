import { describe, expect, test } from "bun:test"
import { phoneChatLink, remoteURL } from "../src/remote"
import { LOCALCODE_MENU, offeredNames } from "../src/util/localcode-menu"

const address = { kind: "tailscale" as const, host: "100.101.102.103" }

describe("Continue on phone", () => {
  test("the link opens one chat through the Mac's proxy", () => {
    expect(phoneChatLink(address, 4097, "ses_AbC123")).toBe("http://100.101.102.103:4097/localcode/open/ses_AbC123")
    expect(phoneChatLink(address, 4097, "ses_AbC123")!.startsWith(remoteURL(address, 4097))).toBe(true)
  })

  test("IDs the proxy would refuse give no link", () => {
    expect(phoneChatLink(address, 4097, "")).toBeUndefined()
    expect(phoneChatLink(address, 4097, "../etc")).toBeUndefined()
    expect(phoneChatLink(address, 4097, "a b")).toBeUndefined()
    expect(phoneChatLink(address, 4097, "a".repeat(129))).toBeUndefined()
  })

  test("/phone is offered with Experimental features off, so it can say how to turn them on; /remote is not", () => {
    expect(LOCALCODE_MENU.has("phone")).toBe(true)
    expect(offeredNames({ slash: { name: "phone" } }, {})).toEqual(["phone"])
    expect(offeredNames({ slash: { name: "remote" } }, {})).toEqual([])
    expect(offeredNames({ slash: { name: "remote" } }, { enabled: true })).toEqual(["remote"])
  })
})
