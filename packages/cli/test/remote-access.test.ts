import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import http from "node:http"
import type { AddressInfo } from "node:net"
import { RemoteAccess } from "../src/services/remote-access"

const SECRET = "server-password-never-leaves"
const AUTH = RemoteAccess.basicAuthorization({ username: "opencode", password: SECRET })!

let upstream: http.Server
let seen: http.IncomingHttpHeaders[] = []
let remote: RemoteAccess.Host
let saved: RemoteAccess.StoredDevice[] = []
let base = ""

beforeEach(async () => {
  seen = []
  saved = []
  upstream = http.createServer((req, res) => {
    seen.push(req.headers)
    if (req.headers.authorization !== AUTH) {
      res.writeHead(401, { "www-authenticate": 'Basic realm="x"' })
      return res.end()
    }
    if (req.url === "/api/events") {
      res.writeHead(200, { "content-type": "text/event-stream" })
      res.write("data: one\n\n")
      setTimeout(() => res.end("data: two\n\n"), 50)
      return
    }
    res.writeHead(200, { "content-type": "application/json", "access-control-allow-origin": "*" })
    res.end(JSON.stringify({ path: req.url, method: req.method, echo: SECRET.length }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  remote = RemoteAccess.make({
    target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
    authorization: AUTH,
    store: { load: () => saved, save: (list) => void (saved = [...list]) },
    discover: () => [{ kind: "lan", host: "127.0.0.1" }],
    notify: () => {},
  })
  const state = await remote.start({ lan: true })
  base = `http://127.0.0.1:${state.port}`
})

afterEach(async () => {
  await remote.stop()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
})

async function pairDevice() {
  const { code } = remote.pair()
  const response = await fetch(`${base}/auth/connect/${code}`, {
    redirect: "manual",
    headers: { "user-agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Safari/604.1" },
  })
  const cookie = response.headers.get("set-cookie") ?? ""
  return { response, cookie: cookie.split(";")[0]!, raw: cookie, code }
}

describe("remote access", () => {
  test("only listens on the chosen addresses, and only after start", async () => {
    await remote.stop()
    expect(await fetch(base).catch(() => "refused")).toBe("refused")
    const off = await remote.start({ lan: false })
    // No Tailscale address and Wi-Fi not opted in: nothing is opened.
    expect(off.addresses).toEqual([])
    expect(off.port).toBe(0)
  })

  test("an unpaired browser gets no access and no server credentials", async () => {
    const response = await fetch(`${base}/api/session`)
    expect(response.status).toBe(401)
    expect(seen).toHaveLength(0)
    expect(response.headers.get("www-authenticate")).toBeNull()
  })

  test("a forged Authorization header is not passed through", async () => {
    const response = await fetch(`${base}/api/session`, { headers: { authorization: AUTH } })
    expect(response.status).toBe(401)
    expect(seen).toHaveLength(0)
  })

  test("pairing sets a hardened device cookie and stores only its hash", async () => {
    const { response, raw, cookie } = await pairDevice()
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/")
    expect(response.headers.get("referrer-policy")).toBe("no-referrer")
    expect(raw).toContain("HttpOnly")
    expect(raw).toContain("SameSite=Strict")
    const token = cookie.split("=")[1]!
    expect(token.length).toBeGreaterThanOrEqual(43)
    // Paired over the plain-HTTP LAN: a session cookie, kept in memory only.
    expect(raw).not.toContain("Max-Age")
    expect(saved).toHaveLength(0)
    expect(remote.state()!.devices.map((device) => [device.name, device.via])).toEqual([["iPhone (Safari)", "lan"]])
  })

  test("a pairing link works once", async () => {
    const first = await pairDevice()
    const again = await fetch(`${base}/auth/connect/${first.code}`, { redirect: "manual" })
    expect(again.status).toBe(403)
    expect(again.headers.get("set-cookie")).toBeNull()
  })

  test("a wrong pairing code fails, and repeated guesses lock pairing", async () => {
    const { code } = remote.pair()
    for (let i = 0; i < 20; i++) await fetch(`${base}/auth/connect/${"A".repeat(22)}${i}`, { redirect: "manual" })
    const locked = await fetch(`${base}/auth/connect/${code}`, { redirect: "manual" })
    expect(locked.status).toBe(403)
  })

  test("a paired device reaches the server with injected credentials and never sees them", async () => {
    const { cookie } = await pairDevice()
    const response = await fetch(`${base}/api/session?x=1`, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ path: "/api/session?x=1", method: "GET", echo: SECRET.length })
    expect(seen[0]!.authorization).toBe(AUTH)
    expect(seen[0]!.cookie).toBeUndefined()
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
    expect(response.headers.get("x-frame-options")).toBe("DENY")
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'")
  })

  test("the event stream passes through as it is written", async () => {
    const { cookie } = await pairDevice()
    const response = await fetch(`${base}/api/events`, { headers: { cookie } })
    expect(await response.text()).toBe("data: one\n\ndata: two\n\n")
  })

  test("rejects other Host names (DNS rebinding)", async () => {
    const { cookie } = await pairDevice()
    const port = new URL(base).port
    const status = await new Promise<number>((resolve) =>
      http
        .get({ host: "127.0.0.1", port, path: "/api/session", headers: { host: `evil.example:${port}`, cookie } }, (res) =>
          resolve(res.statusCode ?? 0),
        )
        .end(),
    )
    expect(status).toBe(421)
  })

  test("state-changing requests must come from the same origin (CSRF)", async () => {
    const { cookie } = await pairDevice()
    const cross = await fetch(`${base}/api/session`, {
      method: "POST",
      headers: { cookie, origin: "http://evil.example" },
      body: "{}",
    })
    expect(cross.status).toBe(403)
    const missing = await fetch(`${base}/api/session`, { method: "POST", headers: { cookie }, body: "{}" })
    expect(missing.status).toBe(403)
    const same = await fetch(`${base}/api/session`, { method: "POST", headers: { cookie, origin: base }, body: "{}" })
    expect(same.status).toBe(200)
  })

  test("a paired device cannot mint pairing codes for others", async () => {
    const { cookie } = await pairDevice()
    const response = await fetch(`${base}/api/server/pair`, { method: "POST", headers: { cookie, origin: base } })
    expect(response.status).toBe(403)
  })

  test("a LAN sign-in ends when sharing stops", async () => {
    const { cookie } = await pairDevice()
    await remote.stop()
    const state = await remote.start({ lan: true })
    base = `http://127.0.0.1:${state.port}`
    expect((await fetch(`${base}/api/session`, { headers: { cookie } })).status).toBe(401)
  })

  test("a stored device is only honoured over Tailscale, and stores no token", async () => {
    const token = "t".repeat(43)
    const hash = new Bun.CryptoHasher("sha256").update(token).digest("hex")
    saved = [{ id: "a", name: "iPhone (Safari)", created: 1, via: "tailscale", hash }]
    await remote.stop()
    const again = RemoteAccess.make({
      target: base,
      store: { load: () => saved, save: (list) => void (saved = [...list]) },
      discover: () => [{ kind: "lan", host: "127.0.0.1" }],
      notify: () => {},
    })
    const state = await again.start({ lan: true })
    // The LAN listener refuses a Tailscale sign-in.
    const response = await fetch(`http://127.0.0.1:${state.port}/api/session`, {
      headers: { cookie: `localcode_remote=${token}` },
    })
    expect(response.status).toBe(401)
    expect(again.state()!.devices).toHaveLength(1)
    await again.stop()
  })

  test("revoking signs the device out", async () => {
    const { cookie } = await pairDevice()
    remote.revoke()
    expect(remote.state()!.devices).toHaveLength(0)
    expect((await fetch(`${base}/api/session`, { headers: { cookie } })).status).toBe(401)
  })

  test("websocket upgrades are refused", async () => {
    const { cookie } = await pairDevice()
    const port = new URL(base).port
    const result = await new Promise<string>((resolve) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        path: "/api/pty",
        headers: { connection: "Upgrade", upgrade: "websocket", cookie, host: `127.0.0.1:${port}` },
      })
      req.on("upgrade", () => resolve("upgraded"))
      req.on("error", () => resolve("refused"))
      req.on("response", () => resolve("response"))
      req.end()
    })
    expect(result).toBe("refused")
  })
})

describe("content security policy", () => {
  test("only same-origin fetches, keeps the inline-script hash, drops remote origins", () => {
    const policy = RemoteAccess.lockPolicy(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'sha256-abc=' https://cdn.example; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; connect-src * data: blob:",
    )
    expect(policy).toContain("connect-src 'self'")
    expect(policy).toContain("img-src 'self' data: blob:")
    expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval' 'sha256-abc='")
    expect(policy).toContain("frame-ancestors 'none'")
    expect(policy).not.toContain("https:")
    expect(policy).not.toContain("cdn.example")
    expect(policy).not.toContain(" * ")
  })
})

describe("addresses", () => {
  test("classifies Tailscale and private ranges", () => {
    expect(RemoteAccess.isTailscale("100.101.102.103")).toBe(true)
    expect(RemoteAccess.isTailscale("100.63.0.1")).toBe(false)
    expect(RemoteAccess.isPrivate("10.1.2.3")).toBe(true)
    expect(RemoteAccess.isPrivate("172.20.0.1")).toBe(true)
    expect(RemoteAccess.isPrivate("172.32.0.1")).toBe(false)
    expect(RemoteAccess.isPrivate("8.8.8.8")).toBe(false)
  })
})
