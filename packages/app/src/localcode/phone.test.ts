import { afterEach, describe, expect, test } from "bun:test"
import { detectPhone, onPhone, reachMac, resetPhone } from "./phone"

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json; charset=utf-8" } })

afterEach(() => resetPhone())

describe("phone detection", () => {
  test("the proxy's own /localcode/current answer means this is the phone", async () => {
    const fetcher = (async () => json({ sessionID: null })) as unknown as typeof fetch
    expect(await detectPhone(fetcher)).toBe(true)
    expect(onPhone()).toBe(true)
  })

  test("the app's HTML (the Mac's own page) or a failure is not the phone, and is checked again later", async () => {
    let calls = 0
    const html = (async () => {
      calls++
      return new Response("<!doctype html>", { status: 200, headers: { "content-type": "text/html" } })
    }) as unknown as typeof fetch
    expect(await detectPhone(html)).toBe(false)
    expect(onPhone()).toBe(false)
    const broken = (async () => {
      calls++
      throw new TypeError("Load failed")
    }) as unknown as typeof fetch
    expect(await detectPhone(broken)).toBe(false)
    expect(calls).toBe(2)
    expect(onPhone()).toBe(false)
  })

  test("any answer from the Mac is reachable; no answer in time is not", async () => {
    expect(await reachMac((async () => new Response("", { status: 403 })) as unknown as typeof fetch)).toBe(true)
    expect(await reachMac((async () => { throw new TypeError("Load failed") }) as unknown as typeof fetch)).toBe(false)
    const hang = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as unknown as typeof fetch
    expect(await reachMac(hang, 20)).toBe(false)
  })
})
