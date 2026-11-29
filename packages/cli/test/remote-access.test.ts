import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { RemoteAccess } from "../src/services/remote-access"

const SECRET = "server-password-never-leaves"
const AUTH = RemoteAccess.basicAuthorization({ username: "opencode", password: SECRET })!
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"

let upstream: http.Server
let seen: { url?: string; headers: http.IncomingHttpHeaders }[] = []
let remote: RemoteAccess.Host
let saved: RemoteAccess.StoredDevice[] = []
let notes: string[] = []
let peerOK = true
let peerDelay = 0
let localPeer = false
let clock = Date.now()
let base = ""

function makeRemote(target: string) {
  return RemoteAccess.make({
    target,
    authorization: AUTH,
    store: { load: () => saved, save: (list) => void (saved = [...list]) },
    discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
    verifyPeer: async () => {
      if (peerDelay) await new Promise((resolve) => setTimeout(resolve, peerDelay))
      return peerOK
    },
    tailscaleAvailable: () => true,
    notify: (message) => void notes.push(message),
    now: () => clock,
    isLocal: () => localPeer,
    lock: (fn) => fn(),
  })
}

beforeEach(async () => {
  seen = []
  saved = []
  notes = []
  peerOK = true
  peerDelay = 0
  localPeer = false
  clock = Date.now()
  upstream = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers })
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
    res.writeHead(200, {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "set-cookie": "upstream=1",
      "content-security-policy": "default-src 'self'; connect-src * data:; img-src https:",
    })
    res.end(JSON.stringify({ path: req.url, method: req.method }))
  })
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  remote = makeRemote(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
  const state = await remote.start()
  base = `http://127.0.0.1:${state.port}`
})

afterEach(async () => {
  await remote.stop()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
})

async function redeem(code: string) {
  return fetch(`${base}/auth/connect/${code}`, { redirect: "manual", headers: { "user-agent": IPHONE } })
}

async function pairDevice(options: { approve?: boolean } = {}) {
  const { code } = remote.pair()
  const first = await redeem(code)
  const wait = first.headers.get("location") ?? ""
  const digits = await checkDigits(wait)
  if (options.approve !== false) expect(remote.approve(digits)).toBe("approved")
  const second = await fetch(`${base}${wait}`, { redirect: "manual" })
  const raw = second.headers.get("set-cookie") ?? ""
  return { first, second, wait, raw, cookie: raw.split(";")[0]!, code }
}

// The six digits the phone's wait page shows, as the owner would read them off the iPhone.
async function checkDigits(wait: string) {
  const body = await (await fetch(`${base}${wait}`, { redirect: "manual" })).text()
  return body.match(/id="check"[^>]*>(\d{3}) (\d{3})</)!.slice(1).join("")
}

function rawRequest(lines: string) {
  const port = Number(new URL(base).port)
  return new Promise<string>((resolve) => {
    const socket = net.connect(port, "127.0.0.1", () => socket.write(lines))
    let data = ""
    socket.on("data", (chunk) => (data += chunk.toString()))
    socket.on("close", () => resolve(data))
    socket.on("error", () => resolve(data || "error"))
    setTimeout(() => socket.destroy(), 1500)
  })
}

describe("network and identity", () => {
  test("nothing listens before start or after stop", async () => {
    await remote.stop()
    expect(await fetch(base).catch(() => "refused")).toBe("refused")
  })

  test("without Tailscale it refuses to share and says why", async () => {
    await remote.stop()
    const none = RemoteAccess.make({ target: base, discover: () => [], store: { load: () => [], save: () => {} } })
    expect((await none.start()).problem).toBe("no-tailscale")
    expect(none.state()).toBeUndefined()
    const nocli = RemoteAccess.make({
      target: base,
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      tailscaleAvailable: () => false,
      store: { load: () => [], save: () => {} },
    })
    expect((await nocli.start()).problem).toBe("no-tailscale-cli")
  })

  test("a peer that is not the owner's own Tailscale device is dropped before HTTP", async () => {
    await remote.stop()
    peerOK = false
    const state = await remote.start()
    base = `http://127.0.0.1:${state.port}`
    expect(await fetch(`${base}/`).then((r) => r.status).catch(() => "dropped")).toBe("dropped")
  })

  test("a refused peer gets nothing even when the identity check is slow (no fail-open window)", async () => {
    await remote.stop()
    peerOK = false
    peerDelay = 300
    const state = await remote.start()
    base = `http://127.0.0.1:${state.port}`
    const { code } = remote.pair()
    const host = new URL(base).host
    const reply = await rawRequest(`GET /auth/connect/${code} HTTP/1.1\r\nHost: ${host}\r\n\r\nGET /api/x HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
    expect(reply).toBe("")
    expect(remote.state()!.requests).toHaveLength(0)
    expect(seen).toHaveLength(0)
  })

  test("connections from this Mac's own addresses are refused", async () => {
    localPeer = true
    expect(await fetch(`${base}/`).then((r) => r.status).catch(() => "dropped")).toBe("dropped")
  })

  test("Tailscale identity: same user only, never tagged or shared nodes", () => {
    const self = { Self: { UserID: 42 } }
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 42 }, Node: { User: 42 } })).toBe(true)
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 7 }, Node: { User: 7 } })).toBe(false)
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 42 }, Node: { User: 42, Tags: ["tag:server"] } })).toBe(false)
    expect(RemoteAccess.sameUser({ Self: {} }, { UserProfile: { ID: 42 } })).toBe(false)
    expect(RemoteAccess.sameUser({ Self: { UserID: 0 } }, { UserProfile: { ID: 0 } })).toBe(false)
    expect(RemoteAccess.isTailscale("100.101.102.103")).toBe(true)
    expect(RemoteAccess.isTailscale("100.63.0.1")).toBe(false)
    expect(RemoteAccess.isTailscale("10.1.2.3")).toBe(false)
  })
})

describe("pairing", () => {
  test("a valid code only files a request; nothing signs in until the owner approves", async () => {
    const { code } = remote.pair()
    const first = await redeem(code)
    expect(first.status).toBe(303)
    expect(first.headers.get("set-cookie")).toBeNull()
    const wait = first.headers.get("location")!
    const waiting = await fetch(`${base}${wait}`, { redirect: "manual" })
    expect(waiting.status).toBe(200)
    expect(waiting.headers.get("refresh")).toBe("2")
    expect(waiting.headers.get("set-cookie")).toBeNull()
    expect(remote.state()!.requests.map((r) => r.name)).toEqual(["iPhone (Safari)"])
    expect(notes).toHaveLength(1)
  })

  test("approval signs the phone in with a hardened cookie; only the hash is stored", async () => {
    const { second, raw, cookie } = await pairDevice()
    expect(second.status).toBe(303)
    expect(second.headers.get("location")).toBe("/")
    expect(raw).toContain("HttpOnly")
    expect(raw).toContain("SameSite=Strict")
    expect(raw).toContain("Max-Age=")
    const token = cookie.split("=")[1]!
    expect(token.length).toBeGreaterThanOrEqual(43)
    expect(saved).toHaveLength(1)
    expect(JSON.stringify(saved)).not.toContain(token)
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(200)
  })

  test("approval needs the six digits shown on the phone; wrong digits never approve, three wrong deny", async () => {
    const { code } = remote.pair()
    const wait = (await redeem(code)).headers.get("location")!
    const digits = await checkDigits(wait)
    const wrong = digits === "000000" ? "000001" : "000000"
    expect(remote.approve("y")).toBe("wrong")
    expect(remote.approve(wrong)).toBe("wrong")
    expect(remote.approve(wrong)).toBe("denied")
    expect(remote.state()!.requests).toHaveLength(0)
    expect(remote.approve(digits)).toBe("wrong")
    expect((await fetch(`${base}${wait}`, { redirect: "manual" })).status).toBe(403)
  })

  test("closing /remote ends the pairing code", async () => {
    const { code } = remote.pair()
    remote.cancelPairing()
    expect((await redeem(code)).status).toBe(403)
  })

  test("denial ends the request", async () => {
    const { code } = remote.pair()
    const wait = (await redeem(code)).headers.get("location")!
    remote.deny(remote.state()!.requests[0]!.id)
    const response = await fetch(`${base}${wait}`, { redirect: "manual" })
    expect(response.status).toBe(403)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(saved).toHaveLength(0)
  })

  test("an unanswered request expires", async () => {
    const { code } = remote.pair()
    const wait = (await redeem(code)).headers.get("location")!
    clock += 3 * 60 * 1000
    expect((await fetch(`${base}${wait}`, { redirect: "manual" })).status).toBe(403)
  })

  test("a code works once", async () => {
    const { code } = await pairDevice()
    expect((await redeem(code)).status).toBe(403)
  })

  test("a code expires after 5 minutes", async () => {
    const { code } = remote.pair()
    clock += 5 * 60 * 1000 + 1
    expect((await redeem(code)).status).toBe(403)
  })

  test("wrong codes are throttled per address; a new sharing session clears it", async () => {
    const { code } = remote.pair()
    for (let i = 0; i < 10; i++) await redeem(`${"A".repeat(20)}${i}`)
    expect((await redeem(code)).status).toBe(429)
    await remote.stop()
    const state = await remote.start()
    base = `http://127.0.0.1:${state.port}`
    expect((await redeem(remote.pair().code)).status).toBe(303)
  })
})

describe("requests", () => {
  test("an unpaired browser gets nothing and no server credentials", async () => {
    const response = await fetch(`${base}/api/session`)
    expect(response.status).toBe(401)
    expect(seen).toHaveLength(0)
    expect(response.headers.get("www-authenticate")).toBeNull()
  })

  test("a forged Authorization header does not get through", async () => {
    expect((await fetch(`${base}/api/session`, { headers: { authorization: AUTH } })).status).toBe(401)
    expect(seen).toHaveLength(0)
  })

  test("a paired device reaches the server with injected credentials and never sees them", async () => {
    const { cookie } = await pairDevice()
    const response = await fetch(`${base}/api/session?x=1`, {
      headers: { cookie, "x-forwarded-for": "1.2.3.4", forwarded: "for=1.2.3.4" },
    })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ path: "/api/session?x=1", method: "GET" })
    const last = seen.at(-1)!.headers
    expect(last.authorization).toBe(AUTH)
    expect(last.cookie).toBeUndefined()
    expect(last["x-forwarded-for"]).toBeUndefined()
    expect(last.forwarded).toBeUndefined()
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("access-control-allow-origin")).toBeNull()
    expect(response.headers.get("x-frame-options")).toBe("DENY")
    expect(response.headers.get("content-security-policy")).toContain("connect-src 'self'")
    expect(response.headers.get("content-security-policy")).not.toContain("https:")
  })

  test("the event stream passes through as it is written", async () => {
    const { cookie } = await pairDevice()
    const response = await fetch(`${base}/api/events`, { headers: { cookie } })
    expect(await response.text()).toBe("data: one\n\ndata: two\n\n")
  })

  test("other Host names are refused (DNS rebinding)", async () => {
    const { cookie } = await pairDevice()
    const reply = await rawRequest(`GET /api/x HTTP/1.1\r\nHost: evil.example\r\nCookie: ${cookie}\r\n\r\n`)
    expect(reply).toStartWith("HTTP/1.1 421")
  })

  test("absolute-form, protocol-relative and backslash targets are refused", async () => {
    const { cookie } = await pairDevice()
    const host = new URL(base).host
    for (const target of [`http://${host}/api/x`, "//api/x", "/api\\x", "*"]) {
      const reply = await rawRequest(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\n\r\n`)
      expect(reply.slice(0, 12)).not.toBe("HTTP/1.1 200")
    }
    expect(seen).toHaveLength(0)
  })

  test("cross-site and other-port requests are refused (Fetch Metadata, Origin)", async () => {
    const { cookie } = await pairDevice()
    expect((await fetch(`${base}/api/x`, { headers: { cookie, "sec-fetch-site": "same-site" } })).status).toBe(403)
    expect((await fetch(`${base}/api/x`, { headers: { cookie, "sec-fetch-site": "cross-site" } })).status).toBe(403)
    const post = (headers: Record<string, string>) =>
      fetch(`${base}/api/x`, { method: "POST", headers: { cookie, ...headers }, body: "{}" }).then((r) => r.status)
    expect(await post({ origin: "http://evil.example" })).toBe(403)
    expect(await post({ origin: "http://127.0.0.1:3000" })).toBe(403)
    expect(await post({ origin: "null" })).toBe(403)
    expect(await post({})).toBe(403)
    expect(await post({ origin: base, "sec-fetch-site": "same-origin" })).toBe(200)
  })

  test("the server's sign-in and pairing endpoints stay out of reach however they are spelled", async () => {
    const { cookie } = await pairDevice()
    const before = seen.length
    for (const path of [
      "/api/pair",
      "/API/Pair",
      "/api/pair/",
      "/api//pair",
      "/api/./pair",
      "/api/x/../pair",
      "/api/%70air",
      "/api/%2570air",
      "/api/pair;x",
      "/api/pair#x",
      "/api/experimental/mcp/x%2Fconnect",
      "/api/experimental/mcp/x%2fconnect",
      "/api/%2e%2e/api/pair",
      "/api/experimental/schedule",
      "/api/permission/saved/abc",
      "/api/session/abc/environment",
      "/api/rpc/abc/run",
      "/api/experimental/session/import",
      "/auth/connect/abcdefghijklmnopqrstuvwxyz",
      "/AUTH/anything",
      "/api/debug/heap-dump",
      "/api/credential",
      "/api/plugin/update",
      "/api/experimental/mcp/evil",
      "/api/experimental/integration/wellknown",
      "/api/integration/x/connect/command",
      "/api/experimental/config",
      "/api/experimental/persistent-pty/handoff",
    ]) {
      const response = await fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base } })
      expect([400, 403]).toContain(response.status)
    }
    expect(seen.length).toBe(before)
  })

  test("raw '#' targets and encoded MCP adds never reach the server", async () => {
    const { cookie } = await pairDevice()
    const host = new URL(base).host
    const before = seen.length
    for (const line of [`POST /api/pair#x HTTP/1.1`, `PUT /api/experimental/mcp/x%2Fconnect HTTP/1.1`, `PUT /api/experimental/mcp/x/connect HTTP/1.1`]) {
      await rawRequest(`${line}\r\nHost: ${host}\r\nCookie: ${cookie}\r\nOrigin: ${base}\r\nContent-Length: 0\r\n\r\n`)
    }
    expect(seen.length).toBe(before)
  })

  test("the phone gets a self-removing service worker, and approval clears old site data", async () => {
    const sw = await fetch(`${base}/sw.js`)
    expect(await sw.text()).toContain("unregister")
    const { second } = await pairDevice()
    expect(second.headers.get("clear-site-data")).toContain("storage")
  })

  test("an unreadable device store is never written back as empty", async () => {
    const { cookie } = await pairDevice()
    const real = saved
    let reads = 0
    const flaky = RemoteAccess.make({
      target: base,
      store: { load: () => (reads++ === 0 ? real : undefined), save: (list) => void (saved = [...list]) },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      verifyPeer: async () => true,
      tailscaleAvailable: () => true,
      isLocal: () => false,
      lock: (fn) => fn(),
      now: () => clock,
    })
    flaky.revoke()
    expect(saved).toEqual(real)
    expect(cookie).toBeTruthy()
  })

  test("reads and normal writes still reach the server", async () => {
    const { cookie } = await pairDevice()
    const get = (path: string) => fetch(`${base}${path}`, { headers: { cookie } }).then((r) => r.status)
    expect(await get("/api/credential")).toBe(200)
    expect(await get("/api/config")).toBe(200)
    const post = (path: string) =>
      fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base }, body: "{}" }).then((r) => r.status)
    expect(await post("/api/session/abc/message")).toBe(200)
    expect(await post("/api/experimental/mcp/github/connect")).toBe(200)
  })

  test("a sign-in only works from the Tailscale address it paired from", async () => {
    const { cookie } = await pairDevice()
    saved = saved.map((device) => ({ ...device, peer: "100.100.100.100" }))
    clock += 61_000
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(401)
  })

  test("a sign-out in another LocalCode window reaches this one within a minute", async () => {
    const { cookie } = await pairDevice()
    saved = []
    clock += 61_000
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(401)
  })

  test("websocket upgrades and CONNECT are refused", async () => {
    const { cookie } = await pairDevice()
    const host = new URL(base).host
    const upgrade = await rawRequest(
      `GET /api/pty HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`,
    )
    expect(upgrade).not.toContain("101")
    const connect = await rawRequest(`CONNECT example.com:443 HTTP/1.1\r\nHost: example.com:443\r\n\r\n`)
    expect(connect).not.toContain("200")
  })

  test("a cookie tossed in from another port neither signs in nor signs the owner out", async () => {
    const { cookie } = await pairDevice()
    expect((await fetch(`${base}/api/x`, { headers: { cookie: `localcode_remote=forged; ${cookie}` } })).status).toBe(200)
    expect((await fetch(`${base}/api/x`, { headers: { cookie: "localcode_remote=forged" } })).status).toBe(401)
  })

  test("signing out drops the device and its sign-in", async () => {
    const { cookie } = await pairDevice()
    remote.revoke()
    expect(saved).toHaveLength(0)
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(401)
  })

  test("a device unused for 30 days expires", async () => {
    const { cookie } = await pairDevice()
    clock += 31 * 24 * 60 * 60 * 1000
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(401)
    expect(saved).toHaveLength(0)
  })
})

describe("helpers", () => {
  test("lockPolicy never loosens: sandbox and 'none' survive", () => {
    const artifact = RemoteAccess.lockPolicy("sandbox allow-scripts")
    expect(artifact).toContain("sandbox allow-scripts")
    const media = RemoteAccess.lockPolicy("default-src 'none'; img-src 'self'; sandbox")
    expect(media).toContain("script-src 'none'")
    expect(media).toContain("connect-src 'none'")
    expect(media).toMatch(/(^|; )sandbox($|;)/)
    expect(RemoteAccess.lockPolicy("script-src 'self' 'nonce-abc' 'strict-dynamic'")).toContain("script-src 'self'")
    expect(RemoteAccess.lockPolicy("script-src 'self' 'nonce-abc' 'strict-dynamic'")).not.toContain("nonce")
  })

  test("lockPolicy keeps only same-origin sources and the inline-script hash", () => {
    const policy = RemoteAccess.lockPolicy(
      "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' 'sha256-abc=' https://cdn.example; style-src 'self' 'unsafe-inline'; img-src 'self' data: https: blob:; connect-src * data: blob:",
    )
    expect(policy).toContain("connect-src 'self'")
    expect(policy).toContain("img-src 'self' data: blob:")
    expect(policy).toContain("script-src 'self' 'wasm-unsafe-eval' 'sha256-abc='")
    expect(policy).toContain("frame-ancestors 'none'")
    expect(policy).not.toContain("'unsafe-eval'")
    expect(policy).not.toContain("https:")
    expect(policy).not.toContain("cdn.example")
  })

  test("canonicalPath decodes, folds and resolves", () => {
    expect(RemoteAccess.canonicalPath("/API//Server/./x/../Pair/")).toBe("/api/server/pair")
    expect(RemoteAccess.canonicalPath("/api/server/%2570air")).toBeUndefined()
    expect(RemoteAccess.canonicalPath("/api/server/%70air")).toBe("/api/server/pair")
    expect(RemoteAccess.canonicalPath("/api/x%2Fy")).toBeUndefined()
    expect(RemoteAccess.canonicalPath("/api/pair#x")).toBeUndefined()
    expect(RemoteAccess.canonicalPath("/%E0%A4%A")).toBeUndefined()
    expect(RemoteAccess.canonicalPath("/a%00b")).toBeUndefined()
  })

  test("device names are fixed labels, whatever the User-Agent says", () => {
    expect(RemoteAccess.deviceName(IPHONE)).toBe("iPhone (Safari)")
    expect(RemoteAccess.deviceName('"; do shell script "rm -rf ~" --')).toBe("browser")
  })
})
