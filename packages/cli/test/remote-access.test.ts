import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { mkdtempSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { RemoteAccess } from "../src/services/remote-access"
import { RemoteHost } from "../src/services/remote-host"
import { LiveView } from "../src/services/live-view"

// Audit log and sign-out file go to a throwaway folder, never the real one in HOME.
process.env.LOCALCODE_AGENT_RUN_DIR = mkdtempSync(path.join(os.tmpdir(), "remote-access-test-"))

const SECRET = "server-password-never-leaves"
const AUTH = RemoteAccess.basicAuthorization({ username: "opencode", password: SECRET })!
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"

let upstream: http.Server
let seen: { url?: string; headers: http.IncomingHttpHeaders }[] = []
let remote: RemoteAccess.Host
let saved: RemoteAccess.StoredDevice[] = []
let signedOut = 0
let notes: string[] = []
let peerOK = true
let peerDelay = 0
let localPeer = false
let clock = Date.now()
let base = ""

function makeRemote(target: string, control?: { url: string; token: string }) {
  return RemoteAccess.make({
    target,
    control,
    authorization: AUTH,
    store: { load: () => saved, save: (list) => void (saved = [...list]) },
    signOuts: { load: () => signedOut, save: (at) => ((signedOut = at), true) },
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
    log: () => {},
  })
}

beforeEach(async () => {
  seen = []
  saved = []
  signedOut = 0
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
    expect(second.headers.get("location")).toBe("/?open=current")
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

  test("the phone gets a self-removing service worker; approval never clears site data (it would drop the cookie)", async () => {
    const sw = await fetch(`${base}/sw.js`)
    expect(await sw.text()).toContain("unregister")
    const { second } = await pairDevice()
    expect(second.headers.get("clear-site-data")).toBeNull()
  })

  test("icons and the manifest load without a sign-in; nothing else does", async () => {
    expect((await fetch(`${base}/icons/prod/apple-touch-icon.png`)).status).toBe(200)
    expect((await fetch(`${base}/favicon.ico`)).status).toBe(200)
    expect((await fetch(`${base}/site.webmanifest`)).status).toBe(200)
    expect((await fetch(`${base}/icons/../api/x`)).status).toBe(401)
    expect((await fetch(`${base}/icons/prod/x.js`)).status).toBe(401)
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

  test("a store that cannot be written never signs a phone out on refresh", async () => {
    await remote.stop()
    let stored: RemoteAccess.StoredDevice[] = []
    const broken = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      store: { load: () => [], save: () => false },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      verifyPeer: async () => true,
      tailscaleAvailable: () => true,
      isLocal: () => false,
      lock: (fn) => fn(),
      log: () => {},
      now: () => clock,
    })
    const state = await broken.start()
    const b = `http://127.0.0.1:${state.port}`
    const { code } = broken.pair()
    const wait = (await fetch(`${b}/auth/connect/${code}`, { redirect: "manual" })).headers.get("location")!
    const body = await (await fetch(`${b}${wait}`, { redirect: "manual" })).text()
    broken.approve(body.match(/id="check"[^>]*>(\d{3}) (\d{3})</)!.slice(1).join(""))
    const cookie = ((await fetch(`${b}${wait}`, { redirect: "manual" })).headers.get("set-cookie") ?? "").split(";")[0]!
    expect(stored).toEqual([])
    for (const step of [0, 11_000, 61_000, 3_600_000]) {
      clock += step
      expect((await fetch(`${b}/api/x`, { headers: { cookie } })).status).toBe(200)
    }
    await broken.stop()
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

describe("tailscale", () => {
  test("phones are iOS devices of the same Tailscale user only", async () => {
    const { Tailscale } = await import("../src/services/tailscale")
    const status = {
      Self: { UserID: 7 },
      Peer: {
        a: { UserID: 7, OS: "iOS", HostName: "iphone", Online: true },
        b: { UserID: 8, OS: "iOS", HostName: "someone-elses", Online: true },
        c: { UserID: 7, OS: "macOS", HostName: "laptop", Online: true },
      },
    }
    expect(Tailscale.phonesOf(status)).toEqual([{ name: "iphone", online: true }])
    expect(Tailscale.phonesOf({ Self: { UserID: 0 }, Peer: status.Peer })).toEqual([])
  })
})

describe("LocalCode model manager from the phone", () => {
  const TOKEN = "supervisor-token-never-leaves"
  let control: http.Server
  let calls: { method?: string; url?: string; headers: http.IncomingHttpHeaders; body: string }[] = []

  beforeEach(async () => {
    calls = []
    control = http.createServer((req, res) => {
      let body = ""
      req.on("data", (chunk) => (body += chunk))
      req.on("end", () => {
        calls.push({ method: req.method, url: req.url, headers: req.headers, body })
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "control=1" })
        res.end(JSON.stringify({ ok: true, path: req.url }))
      })
    })
    await new Promise<void>((resolve) => control.listen(0, "127.0.0.1", resolve))
    await remote.stop()
    remote = makeRemote(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`, {
      url: `http://127.0.0.1:${(control.address() as AddressInfo).port}`,
      token: TOKEN,
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
  })

  afterEach(async () => {
    await new Promise<void>((resolve) => control.close(() => resolve()))
  })

  const post = (cookie: string, path: string, body: string, type = "application/json") =>
    fetch(`${base}${path}`, { method: "POST", headers: { cookie, origin: base, "content-type": type }, body })

  test("only model, vision and benchmark actions map to the supervisor", () => {
    expect(RemoteAccess.controlRoute("/localcode/status", "GET", "")).toBe("/status")
    expect(RemoteAccess.controlRoute("/localcode/quants", "GET", "group=qwen&x=1")).toBe("/quants?group=qwen")
    expect(RemoteAccess.controlRoute("/localcode/quants", "GET", "group=hf%3Abartowski%2FFoo-7B-GGUF")).toBe(
      "/quants?group=hf%3Abartowski%2FFoo-7B-GGUF",
    )
    expect(RemoteAccess.controlRoute("/localcode/quants", "GET", "group=hf%3A..%2Fx")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/quants", "GET", "group=hf%3Aa%2Fb%2Fc")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/quants", "GET", "group=file%3AMy-Model.Q4_K_M.gguf")).toBe(
      "/quants?group=file%3AMy-Model.Q4_K_M.gguf",
    )
    for (const bad of ["file%3A..%2Fx.gguf", "file%3Aa%2Fb.gguf", "file%3Anot-a-model.txt", "file%3A.hidden.gguf"])
      expect(RemoteAccess.controlRoute("/localcode/quants", "GET", `group=${bad}`)).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/hf/search", "GET", "q=qwen+coder&x=1")).toBe("/hf/search?q=qwen%20coder")
    expect(RemoteAccess.controlRoute("/localcode/hf/search", "GET", "")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/hf/search", "GET", `q=${"a".repeat(201)}`)).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/hf/search", "POST", "q=x")).toBeUndefined()
    // Computer use, as in the Mac's plugins screen: install (the supervisor asks for confirm: true), on/off, its
    // permission guide (opens on the Mac's screen), cancel and remove. Nothing else under /plugins.
    expect(RemoteAccess.controlRoute("/localcode/plugins", "GET", "")).toBe("/plugins")
    for (const action of ["enable", "install", "remove", "permissions", "cancel"])
      expect(RemoteAccess.controlRoute(`/localcode/plugins/${action}`, "POST", "")).toBe(`/plugins/${action}`)
    expect(RemoteAccess.controlRoute("/localcode/plugins/install", "GET", "")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/plugins/other", "POST", "")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/select", "POST", "")).toBe("/select")
    expect(RemoteAccess.controlRoute("/localcode/vision/install", "POST", "")).toBe("/vision/install")
    expect(RemoteAccess.controlRoute("/localcode/bench/cancel", "POST", "")).toBe("/bench/cancel")
    expect(RemoteAccess.controlRoute("/localcode/import/detect", "GET", "")).toBe("/import/detect")
    expect(RemoteAccess.controlRoute("/localcode/import/apply", "POST", "")).toBe("/import/apply")
    expect(RemoteAccess.controlRoute("/localcode/marketplace", "GET", "")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/marketplace/install", "POST", "")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/voice/speak", "POST", "")).toBeUndefined()
    expect(RemoteAccess.controlRoute("/localcode/server", "GET", "")).toBe("/server")
    expect(RemoteAccess.controlRoute("/localcode/server/stop", "POST", "")).toBe("/server/stop")
    expect(RemoteAccess.controlRoute("/localcode/server/port", "POST", "")).toBe("/server/port")
    expect(RemoteAccess.controlRoute("/localcode/support/report", "POST", "")).toBe("/support/report")
    expect(RemoteAccess.controlRoute("/localcode/support/report", "GET", "")).toBeUndefined()
    for (const [path, method] of [
      ["/localcode/models_dir", "POST"],
      ["/localcode/server/key", "GET"],
      ["/localcode/models_dir", "GET"],
      ["/localcode/decision", "POST"],
      ["/localcode/voice/start", "POST"],
      ["/localcode/status", "POST"],
      ["/localcode/select", "GET"],
      ["/localcode/select", "PUT"],
      ["/localcode/quants", "GET"],
    ] as const)
      expect(RemoteAccess.controlRoute(path, method, path.endsWith("quants") ? "group=../x" : "")).toBeUndefined()
  })

  test("a paired phone reads status; the token is added Mac-side and none of the phone's headers pass", async () => {
    const { cookie } = await pairDevice()
    const res = await fetch(`${base}/localcode/status`, { headers: { cookie, "x-localcode-token": "phone-guess" } })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true, path: "/status" })
    expect(res.headers.get("set-cookie")).toBeNull()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.headers["x-localcode-token"]).toBe(TOKEN)
    expect(calls[0]!.headers.cookie).toBeUndefined()
    expect(calls[0]!.headers.origin).toBeUndefined()
    expect(calls[0]!.headers.authorization).toBeUndefined()
  })

  test("an unpaired request never reaches the supervisor", async () => {
    expect((await fetch(`${base}/localcode/status`)).status).toBe(401)
    expect((await post("", "/localcode/select", "{}")).status).toBe(401)
    expect(calls).toHaveLength(0)
  })

  test("writes need same-origin JSON objects of modest size", async () => {
    const { cookie } = await pairDevice()
    const cross = await fetch(`${base}/localcode/select`, {
      method: "POST",
      headers: { cookie, origin: "http://evil.example", "content-type": "application/json" },
      body: "{}",
    })
    expect(cross.status).toBe(403)
    expect((await post(cookie, "/localcode/select", "[1]")).status).toBe(400)
    expect((await post(cookie, "/localcode/select", "{}", "text/plain")).status).toBe(415)
    expect((await post(cookie, "/localcode/select", "[1]")).status).toBe(400)
    expect((await post(cookie, "/localcode/select", "not json")).status).toBe(400)
    expect((await post(cookie, "/localcode/select", JSON.stringify({ pad: "x".repeat(20_000) })).catch(() => ({ status: 413 }))).status).toBe(413)
    expect((await post(cookie, "/localcode/models_dir", JSON.stringify({ path: "/" }))).status).toBe(404)
    expect((await post(cookie, "/localcode/server/key", "{}")).status).toBe(404)
    expect(calls).toHaveLength(0)
    const ok = await post(cookie, "/localcode/select", JSON.stringify({ group: "qwen", filename: "q.gguf" }))
    expect(ok.status).toBe(200)
    expect(calls[0]!.body).toBe(JSON.stringify({ group: "qwen", filename: "q.gguf" }))
    expect(calls[0]!.headers["content-type"]).toBe("application/json")
  })

  test("encoded and dotted paths cannot reach other supervisor routes", async () => {
    const { cookie } = await pairDevice()
    for (const path of [
      "/localcode/select/../models_dir",
      "/localcode/%2e%2e/models_dir",
      "/localcode%2Fmodels_dir",
      "/localcode/models_dir",
      "/localcode/voice/start",
      "/localcode//status",
    ])
      await post(cookie, path, "{}")
    // Whatever the client or the path rules make of these, none reaches the model manager.
    expect(calls).toHaveLength(0)
    for (const path of ["/localcode/select/%2E%2E/models_dir", "/localcode/select;/../models_dir", "/localcode\\models_dir"]) {
      const reply = await rawRequest(`POST ${path} HTTP/1.1\r\nHost: ${new URL(base).host}\r\nCookie: ${cookie}\r\nOrigin: ${base}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`)
      expect(reply).toMatch(/^HTTP\/1\.1 (400|404) /)
    }
    expect(calls).toHaveLength(0)
  })

  test("without a supervisor the route is absent", async () => {
    await remote.stop()
    remote = makeRemote(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
    base = `http://127.0.0.1:${(await remote.start()).port}`
    const { cookie } = await pairDevice()
    expect((await fetch(`${base}/localcode/status`, { headers: { cookie } })).status).toBe(404)
    expect(seen.some((call) => call.url?.startsWith("/localcode"))).toBe(false)
  })
})

describe("the phone lands in the chat open on the Mac", () => {
  test("approval sends the phone to open=current, which reports the Mac's chat to paired devices only", async () => {
    const { second, cookie } = await pairDevice()
    expect(second.headers.get("location")).toBe("/?open=current")
    expect((await fetch(`${base}/localcode/current`)).status).toBe(401)
    expect(await (await fetch(`${base}/localcode/current`, { headers: { cookie } })).json()).toEqual({ sessionID: null })
    remote.setCurrentSession("ses_abc123")
    expect(await (await fetch(`${base}/localcode/current`, { headers: { cookie } })).json()).toEqual({ sessionID: "ses_abc123" })
    remote.setCurrentSession("../../etc")
    expect(await (await fetch(`${base}/localcode/current`, { headers: { cookie } })).json()).toEqual({ sessionID: null })
    expect(seen.some((call) => call.url?.startsWith("/localcode"))).toBe(false)
  })
})

describe("the Mac's session switches from the phone", () => {
  let stored: RemoteAccess.PhoneSettings = { sandbox: true, sandbox_network: true, permissions: "prompt", disabled_skills: [], reasoning: "off", project_context: true, experimental: false }
  beforeEach(async () => {
    stored = { sandbox: true, sandbox_network: true, permissions: "prompt", disabled_skills: [], reasoning: "off", project_context: true, experimental: false }
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      store: { load: () => saved, save: (list) => void (saved = [...list]) },
      signOuts: { load: () => signedOut, save: (at) => ((signedOut = at), true) },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      verifyPeer: async () => peerOK,
      tailscaleAvailable: () => true,
      notify: () => {},
      now: () => clock,
      isLocal: () => localPeer,
      lock: (fn) => fn(),
      log: () => {},
      settings: {
        get: async () => stored,
        set: async (change) => (stored = { ...stored, ...change }),
      },
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
  })

  test("only the four switches, with exact types, from a paired same-origin phone", async () => {
    expect(RemoteAccess.settingsChange({ sandbox: false })).toEqual({ sandbox: false })
    expect(RemoteAccess.settingsChange({ disabled_skills: ["tidy", "tidy"] })).toEqual({ disabled_skills: ["tidy"] })
    expect(RemoteAccess.settingsChange({ reasoning: "high" })).toEqual({ reasoning: "high" })
    expect(RemoteAccess.settingsChange({ reasoning: "on" })).toBeUndefined()
    expect(RemoteHost.phoneSettings({ session: { reasoning: "on" } }).reasoning).toBe("medium")
    expect(RemoteHost.phoneSettings({ session: { reasoning: "loud" } }).reasoning).toBe("off")
    expect(RemoteHost.phoneSettings({}).reasoning).toBe("off")
    expect(RemoteAccess.settingsChange({ experimental: true, project_context: false })).toEqual({ experimental: true, project_context: false })
    expect(RemoteAccess.settingsChange({ experimental: "yes" })).toBeUndefined()
    expect(RemoteHost.phoneSettings({}).project_context).toBe(true)
    expect(RemoteHost.phoneSettings({ session: { project_context: false }, experimental: { enabled: true } })).toMatchObject({
      project_context: false,
      experimental: true,
    })
    for (const bad of [{}, [], null, { sandbox: "false" }, { permissions: "yolo" }, { model: "x" }, { sandbox: true, shell: "rm" }, { disabled_skills: ["../x"] }])
      expect(RemoteAccess.settingsChange(bad)).toBeUndefined()
    expect((await fetch(`${base}/localcode/settings`)).status).toBe(401)
    const { cookie } = await pairDevice()
    expect(await (await fetch(`${base}/localcode/settings`, { headers: { cookie } })).json()).toEqual(stored)
    const cross = await fetch(`${base}/localcode/settings`, {
      method: "POST",
      headers: { cookie, origin: "http://evil.example", "content-type": "application/json" },
      body: JSON.stringify({ sandbox: false }),
    })
    expect(cross.status).toBe(403)
    expect(stored.sandbox).toBe(true)
    const bad = await fetch(`${base}/localcode/settings`, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ sandbox: false, provider: "x" }),
    })
    expect(bad.status).toBe(400)
    expect(stored.sandbox).toBe(true)
    const ok = await fetch(`${base}/localcode/settings`, {
      method: "POST",
      headers: { cookie, origin: base, "content-type": "application/json" },
      body: JSON.stringify({ sandbox: false, permissions: "autoaccept" }),
    })
    expect(ok.status).toBe(200)
    expect(stored).toEqual({ sandbox: false, sandbox_network: true, permissions: "autoaccept", disabled_skills: [], reasoning: "off", project_context: true, experimental: false })
    expect(seen.some((call) => call.url?.startsWith("/localcode"))).toBe(false)
  })
})

describe("Live view from the phone", () => {
  let stored: RemoteAccess.PhoneSettings
  let frame: LiveView.Frame
  let captures = 0
  beforeEach(async () => {
    stored = { sandbox: true, sandbox_network: true, permissions: "prompt", disabled_skills: [], reasoning: "off", project_context: true, experimental: false }
    frame = { jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]) }
    captures = 0
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      store: { load: () => saved, save: (list) => void (saved = [...list]) },
      signOuts: { load: () => signedOut, save: (at) => ((signedOut = at), true) },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      verifyPeer: async () => peerOK,
      tailscaleAvailable: () => true,
      notify: () => {},
      now: () => clock,
      isLocal: () => localPeer,
      lock: (fn) => fn(),
      log: () => {},
      settings: { get: async () => stored, set: async (change) => (stored = { ...stored, ...change }) },
      liveFrame: async () => (captures++, frame),
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
  })

  test("a paired phone gets a JPEG only while Experimental features is on, and plain-English errors", async () => {
    expect((await fetch(`${base}/localcode/live/frame`)).status).toBe(401)
    const { cookie } = await pairDevice()
    const off = await fetch(`${base}/localcode/live/frame`, { headers: { cookie } })
    expect(off.status).toBe(403)
    expect(await off.json()).toEqual({ error: LiveView.OFF })
    expect(captures).toBe(0)

    stored = { ...stored, experimental: true }
    const on = await fetch(`${base}/localcode/live/frame`, { headers: { cookie } })
    expect(on.status).toBe(200)
    expect(on.headers.get("content-type")).toBe("image/jpeg")
    expect(on.headers.get("cache-control")).toBe("no-store")
    expect(Buffer.from(await on.arrayBuffer())).toEqual(Buffer.from([0xff, 0xd8, 0xff, 0xd9]))

    frame = { error: LiveView.NO_PERMISSION }
    const failed = await fetch(`${base}/localcode/live/frame`, { headers: { cookie } })
    expect(failed.status).toBe(503)
    expect(await failed.json()).toEqual({ error: LiveView.NO_PERMISSION })

    // Read-only: no other method, and never forwarded to the agent's server or the model manager.
    const post = await fetch(`${base}/localcode/live/frame`, { method: "POST", headers: { cookie, origin: base } })
    expect(post.status).toBe(404)
    const cross = await fetch(`${base}/localcode/live/frame`, { headers: { cookie, "sec-fetch-site": "cross-site" } })
    expect(cross.status).toBe(403)
    expect(seen.some((call) => call.url?.startsWith("/localcode"))).toBe(false)
  })
})

describe("phone settings in the Mac's settings file", () => {
  test("Experimental features is written where the Mac reads it", async () => {
    const draft: any = {}
    const access = RemoteHost.settingsAccess({ get: async () => draft, update: async (fn) => (fn(draft), draft) })
    const out = await access.set({ experimental: true, project_context: false, reasoning: "high" })
    expect(draft).toEqual({ session: { project_context: false, reasoning: "high" }, experimental: { enabled: true } })
    expect(out).toMatchObject({ experimental: true, project_context: false, reasoning: "high" })
  })
})

describe("sign out every device sticks", () => {
  test("a Keychain that cannot be read during sign-out does not bring the phone back", async () => {
    const { cookie } = await pairDevice()
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(200)
    const before = [...saved]
    // The Keychain is locked: reads fail, nothing can be written.
    let locked = true
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      store: { load: () => (locked ? undefined : before), save: () => false },
      signOuts: { load: () => signedOut, save: (at) => ((signedOut = at), true) },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      verifyPeer: async () => true,
      tailscaleAvailable: () => true,
      notify: () => {},
      now: () => clock,
      isLocal: () => false,
      lock: (fn) => fn(),
      log: () => {},
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
    expect(remote.revoke()).toBe(true)
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(401)
    // The Keychain unlocks still holding the old list, and the refresh interval passes.
    locked = false
    clock += 11_000
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(401)
    // A phone paired after the sign-out works.
    const fresh = await pairDevice()
    expect((await fetch(`${base}/api/x`, { headers: { cookie: fresh.cookie } })).status).toBe(200)
  })

  test("a sign-out that cannot be saved anywhere says so", async () => {
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      store: { load: () => undefined, save: () => false },
      signOuts: { load: () => 0, save: () => false },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      verifyPeer: async () => true,
      tailscaleAvailable: () => true,
      notify: () => {},
      now: () => clock,
      isLocal: () => false,
      lock: (fn) => fn(),
      log: () => {},
    })
    await remote.start()
    expect(remote.revoke()).toBe(false)
  })
})

describe("networks that overlap Tailscale", () => {
  test("sharing refuses to start while another network uses 100.64/10", async () => {
    await remote.stop()
    const overlapped = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      store: { load: () => [], save: () => true },
      signOuts: { load: () => 0, save: () => true },
      discover: () => [{ kind: "tailscale", host: "127.0.0.1" }],
      tailscaleAvailable: () => true,
      overlap: () => true,
      log: () => {},
    })
    const state = await overlapped.start()
    expect(state.problem).toBe("network-overlap")
    expect(state.port).toBe(0)
    expect(state.addresses).toEqual([])
  })
})
