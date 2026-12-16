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

// Audit log and sign-out files go to a throwaway folder, never the real one in HOME.
process.env.LOCALCODE_AGENT_RUN_DIR = mkdtempSync(path.join(os.tmpdir(), "remote-access-test-"))

const SECRET = "server-password-never-leaves"
const AUTH = RemoteAccess.basicAuthorization({ username: "opencode", password: SECRET })!
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"
const OWNER: RemoteAccess.Identity = { kind: "owner", node: "nPHONE1CNTRL", name: "iphone (iOS)" }

let upstream: http.Server
let seen: { url?: string; headers: http.IncomingHttpHeaders }[] = []
let remote: RemoteAccess.Host
let saved: RemoteAccess.StoredDevice[] = []
let signedOut = 0
let nodesOut: RemoteAccess.SignedOutNode[] | undefined = []
let notes: string[] = []
let who: RemoteAccess.Identity | "throw" = OWNER
let whoDelay = 0
let whoCalls = 0
let localPeer = false
let clock = Date.now()
let base = ""

// The test doubles every RemoteAccess here shares: device store, sign-out time and signed-out nodes in memory.
function doubles() {
  return {
    store: { load: () => saved, save: (list: ReadonlyArray<RemoteAccess.StoredDevice>) => void (saved = [...list]) },
    signOuts: { load: () => signedOut, save: (at: number) => ((signedOut = at), true) },
    signedOutNodes: {
      load: () => (nodesOut === undefined ? undefined : [...nodesOut]),
      save: (list: ReadonlyArray<RemoteAccess.SignedOutNode>) => ((nodesOut = [...list]), true),
    },
    discover: () => [{ kind: "tailscale" as const, host: "127.0.0.1" }],
    identify: async () => {
      whoCalls++
      if (whoDelay) await new Promise((resolve) => setTimeout(resolve, whoDelay))
      if (who === "throw") throw new Error("tailscale whois failed")
      return who
    },
    tailscaleAvailable: () => true,
    notify: (message: string) => void notes.push(message),
    now: () => clock,
    isLocal: () => localPeer,
    lock: <T>(fn: () => T) => fn(),
    log: () => {},
  }
}

function makeRemote(target: string, control?: { url: string; token: string }) {
  return RemoteAccess.make({ target, control, authorization: AUTH, ...doubles() })
}

beforeEach(async () => {
  seen = []
  saved = []
  signedOut = 0
  nodesOut = []
  notes = []
  who = OWNER
  whoDelay = 0
  whoCalls = 0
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

// An owner device opening LocalCode: no code, no approval. Its first response carries the sign-in cookie.
async function pairDevice(agent = IPHONE) {
  const response = await fetch(`${base}/`, { redirect: "manual", headers: { "user-agent": agent } })
  const raw = response.headers.get("set-cookie") ?? ""
  return { response, raw, cookie: raw.split(";")[0]! }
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

const status = (path: string, init: RequestInit = {}) => fetch(`${base}${path}`, init).then((r) => r.status)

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

  test("another Tailscale account gets a page saying so, and nothing reaches the server", async () => {
    who = { kind: "other" }
    const response = await fetch(`${base}/api/session`, { headers: { "user-agent": IPHONE } })
    expect(response.status).toBe(403)
    expect(await response.text()).toContain("This LocalCode belongs to another Tailscale account")
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(response.headers.get("www-authenticate")).toBeNull()
    expect(seen).toHaveLength(0)
    expect(saved).toHaveLength(0)
    expect((await fetch(`${base}/icons/prod/apple-touch-icon.png`)).status).toBe(403)
  })

  test("a forged Authorization header or cookie does not help another account", async () => {
    const { cookie } = await pairDevice()
    who = { kind: "other" }
    await remote.stop()
    base = `http://127.0.0.1:${(await remote.start()).port}`
    expect(await status("/api/session", { headers: { authorization: AUTH, cookie } })).toBe(403)
    expect(seen).toHaveLength(1)
  })

  test("when Tailscale cannot say who it is (whois fails), the request is refused, never let in", async () => {
    who = "throw"
    const response = await fetch(`${base}/api/x`)
    expect(response.status).toBe(503)
    expect(await response.text()).toContain("Could not check this device")
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(seen).toHaveLength(0)
    // An answer that is not a proper identity is the same refusal.
    await remote.stop()
    who = { kind: "owner", node: "", name: "x" }
    base = `http://127.0.0.1:${(await remote.start()).port}`
    expect(await status("/api/x")).toBe(503)
    expect(seen).toHaveLength(0)
  })

  test("a refusal is re-checked after 30 seconds, a pass is trusted for 10 minutes", async () => {
    who = "throw"
    expect(await status("/api/x")).toBe(503)
    who = OWNER
    expect(await status("/api/x")).toBe(503)
    clock += 31_000
    expect(await status("/api/x")).toBe(200)
    const calls = whoCalls
    clock += 5 * 60_000
    expect(await status("/api/x")).toBe(200)
    expect(whoCalls).toBe(calls)
  })

  test("a refused peer gets nothing even when the identity check is slow (no fail-open window)", async () => {
    who = { kind: "other" }
    whoDelay = 300
    const host = new URL(base).host
    const reply = await rawRequest(`GET /api/x HTTP/1.1\r\nHost: ${host}\r\n\r\nGET /api/y HTTP/1.1\r\nHost: ${host}\r\n\r\n`)
    expect(reply).toStartWith("HTTP/1.1 403")
    expect(reply).not.toContain("set-cookie")
    expect(seen).toHaveLength(0)
  })

  test("connections from this Mac's own addresses are dropped", async () => {
    localPeer = true
    expect(await fetch(`${base}/`).then((r) => r.status).catch(() => "dropped")).toBe("dropped")
    expect(seen).toHaveLength(0)
  })

  test("Tailscale identity: same user only, never tagged or shared-in nodes", () => {
    const self = { Self: { UserID: 42 } }
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 42 }, Node: { User: 42 } })).toBe(true)
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 7 }, Node: { User: 7 } })).toBe(false)
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 42 }, Node: { User: 42, Tags: ["tag:server"] } })).toBe(false)
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 42 }, Node: { User: 42, Sharer: 9 } })).toBe(false)
    expect(RemoteAccess.sameUser(self, { UserProfile: { ID: 42 }, Node: { User: 7 } })).toBe(false)
    expect(RemoteAccess.sameUser({ Self: {} }, { UserProfile: { ID: 42 } })).toBe(false)
    expect(RemoteAccess.sameUser({ Self: { UserID: 0 } }, { UserProfile: { ID: 0 } })).toBe(false)
    expect(RemoteAccess.isTailscale("100.101.102.103")).toBe(true)
    expect(RemoteAccess.isTailscale("100.63.0.1")).toBe(false)
    expect(RemoteAccess.isTailscale("10.1.2.3")).toBe(false)
  })

  test("whois answers map to owner, another account, or unknown", () => {
    const self = { Self: { UserID: 42 } }
    const node = { ID: 123, StableID: "nABC123CNTRL", User: 42, Hostinfo: { Hostname: "Alexs-iPhone", OS: "iOS" } }
    expect(RemoteAccess.identityOf(self, { UserProfile: { ID: 42 }, Node: node })).toEqual({
      kind: "owner",
      node: "nABC123CNTRL",
      name: "Alexs-iPhone (iOS)",
    })
    // Tagged and shared-in nodes, and other users, are another account.
    expect(RemoteAccess.identityOf(self, { UserProfile: { ID: 42 }, Node: { ...node, Tags: ["tag:ci"] } }).kind).toBe("other")
    expect(RemoteAccess.identityOf(self, { UserProfile: { ID: 42 }, Node: { ...node, Sharer: 8 } }).kind).toBe("other")
    expect(RemoteAccess.identityOf(self, { UserProfile: { ID: 8 }, Node: { ...node, User: 8 } }).kind).toBe("other")
    // Nothing usable from Tailscale is unknown (refused).
    expect(RemoteAccess.identityOf(self, {}).kind).toBe("unknown")
    expect(RemoteAccess.identityOf({}, { UserProfile: { ID: 42 }, Node: node }).kind).toBe("unknown")
    expect(RemoteAccess.identityOf(self, { UserProfile: { ID: 42 }, Node: { User: 42 } }).kind).toBe("unknown")
    expect(RemoteAccess.identityOf(self, { UserProfile: { ID: 42 }, Node: { ...node, StableID: "../x" } }).kind).toBe(
      "unknown",
    )
    // Names are plain text, whatever the host name holds.
    expect(RemoteAccess.nodeName({ Hostinfo: { Hostname: '<b>"x"</b>', OS: "iOS" } })).toBe("bxb (iOS)")
    expect(RemoteAccess.nodeName({ Name: "laptop.tail1234.ts.net." })).toBe("laptop")
    expect(RemoteAccess.nodeName({})).toBe("device")
  })
})

describe("owner devices sign in through Tailscale", () => {
  test("an owner device is let in with no pairing and gets a hardened cookie; only the hash is stored", async () => {
    const { response, raw, cookie } = await pairDevice()
    expect(response.status).toBe(200)
    expect(seen).toHaveLength(1)
    expect(raw).toContain("HttpOnly")
    expect(raw).toContain("SameSite=Strict")
    expect(raw).toContain("Max-Age=")
    const token = cookie.split("=")[1]!
    expect(token.length).toBeGreaterThanOrEqual(43)
    expect(saved).toHaveLength(1)
    expect(saved[0]!.node).toBe(OWNER.node)
    expect(saved[0]!.name).toBe("iphone (iOS), Safari")
    expect(JSON.stringify(saved)).not.toContain(token)
    expect(remote.state()!.devices.map((device) => device.name)).toEqual(["iphone (iOS), Safari"])
    // With the cookie: no new sign-in.
    const again = await fetch(`${base}/api/x`, { headers: { cookie } })
    expect(again.status).toBe(200)
    expect(again.headers.get("set-cookie")).toBeNull()
    expect(saved).toHaveLength(1)
    // The Mac is told once, the first time this device signs in.
    expect(notes).toHaveLength(1)
  })

  test("repeat requests work without the cookie; a lost cookie is simply issued again", async () => {
    const first = await pairDevice()
    // A burst of requests without the cookie (the page's first load) shares one sign-in.
    const burst = await Promise.all([1, 2, 3].map(() => fetch(`${base}/api/x`, { headers: { "user-agent": IPHONE } })))
    for (const response of burst) {
      expect(response.status).toBe(200)
      expect(response.headers.get("set-cookie")!.split(";")[0]).toBe(first.cookie)
    }
    expect(saved).toHaveLength(1)
    // Later (iOS Chrome after a network change, say): a new cookie, still the same device in the Mac's list.
    clock += 2 * 60_000
    const later = await fetch(`${base}/api/x`, { headers: { "user-agent": IPHONE } })
    expect(later.status).toBe(200)
    const cookie = later.headers.get("set-cookie")!.split(";")[0]!
    expect(cookie).not.toBe(first.cookie)
    expect(saved).toHaveLength(2)
    expect(remote.state()!.devices).toHaveLength(1)
    expect(notes).toHaveLength(1)
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).headers.get("set-cookie")).toBeNull()
  })

  test("lost cookies do not pile up: a node keeps its newest sign-ins only", async () => {
    for (let i = 0; i < 12; i++) {
      clock += 2 * 60_000
      expect(await status("/api/x", { headers: { "user-agent": IPHONE } })).toBe(200)
    }
    expect(saved.length).toBeLessThanOrEqual(8)
    expect(remote.state()!.devices).toHaveLength(1)
  })

  test("each Tailscale node is its own device", async () => {
    await pairDevice()
    who = { kind: "owner", node: "nLAPTOP2CNTRL", name: "laptop (macOS)" }
    await remote.stop()
    base = `http://127.0.0.1:${(await remote.start()).port}`
    await pairDevice("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0 Safari/537.36")
    expect(remote.state()!.devices.map((device) => device.name).sort()).toEqual([
      "iphone (iOS), Safari",
      "laptop (macOS), Chrome",
    ])
  })

  test("a cookie only counts from the node and address it was issued to; elsewhere a new one is issued", async () => {
    const { cookie } = await pairDevice()
    saved = saved.map((device) => ({ ...device, peer: "100.100.100.100" }))
    clock += 61_000
    const response = await fetch(`${base}/api/x`, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(response.headers.get("set-cookie")!.split(";")[0]).not.toBe(cookie)
  })

  test("a sign-in from an earlier version (no node) learns its node", async () => {
    const { cookie } = await pairDevice()
    saved = saved.map(({ node: _node, ...device }) => device)
    clock += 61_000
    expect(await status("/api/x", { headers: { cookie } })).toBe(200)
    expect(saved[0]!.node).toBe(OWNER.node)
  })

  test("links from the pairing codes of earlier versions just open LocalCode", async () => {
    const response = await fetch(`${base}/auth/connect/abcdefghijklmnopqrstuvwxyz`, { redirect: "manual" })
    expect(response.status).toBe(303)
    expect(response.headers.get("location")).toBe("/?open=current")
    expect(response.headers.get("set-cookie")).toContain("localcode_remote=")
    expect(seen).toHaveLength(0)
  })

  test("a cross-site request gets no cookie and reaches nothing", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const response = await fetch(`${base}/api/x`, { headers: { "sec-fetch-site": site, "user-agent": IPHONE } })
      expect(response.status).toBe(403)
      expect(response.headers.get("set-cookie")).toBeNull()
    }
    const post = await fetch(`${base}/api/session/abc/message`, {
      method: "POST",
      headers: { origin: "http://evil.example" },
      body: "{}",
    })
    expect(post.status).toBe(403)
    expect(post.headers.get("set-cookie")).toBeNull()
    expect(seen).toHaveLength(0)
    expect(saved).toHaveLength(0)
  })
})

describe("signing devices out", () => {
  test("a signed-out device is refused, cookie or not, until the owner allows it again", async () => {
    const { cookie } = await pairDevice()
    const id = remote.state()!.devices[0]!.id
    expect(remote.signOut(id)).toBe(true)
    expect(saved).toHaveLength(0)
    expect(nodesOut!.map((item) => item.node)).toEqual([OWNER.node])
    expect(remote.state()!.signedOut).toEqual([{ node: OWNER.node, name: "iphone (iOS)", at: clock }])
    for (const headers of [{ cookie }, {}, { "user-agent": IPHONE }] as Record<string, string>[]) {
      const response = await fetch(`${base}/api/x`, { headers })
      expect(response.status).toBe(403)
      expect(await response.text()).toContain("This device was signed out on your Mac")
      expect(response.headers.get("set-cookie")).toBeNull()
    }
    expect(seen).toHaveLength(1)
    expect(saved).toHaveLength(0)
    // Allowed again on the Mac: in again, with a fresh cookie.
    expect(remote.allow(OWNER.node)).toBe(true)
    expect(nodesOut).toEqual([])
    const back = await fetch(`${base}/api/x`)
    expect(back.status).toBe(200)
    expect(back.headers.get("set-cookie")).toContain("localcode_remote=")
    expect(remote.allow("nUNKNOWN")).toBe(false)
  })

  test("signing out ends the device's open connections", async () => {
    const { cookie } = await pairDevice()
    const response = await fetch(`${base}/api/events`, { headers: { cookie } })
    const reader = response.body!.getReader()
    await reader.read()
    remote.signOut(remote.state()!.devices[0]!.id)
    const ended = await Promise.race([
      reader.read().then(() => "ended", () => "ended"),
      Bun.sleep(1000).then(() => "open"),
    ])
    expect(ended).toBe("ended")
  })

  test("a sign-out in another LocalCode window reaches this one within seconds", async () => {
    const { cookie } = await pairDevice()
    nodesOut = [{ node: OWNER.node, name: "iphone", at: clock }]
    clock += 11_000
    expect(await status("/api/x", { headers: { cookie } })).toBe(403)
    nodesOut = []
    clock += 11_000
    expect(await status("/api/x")).toBe(200)
  })

  test("a signed-out list that cannot be read refuses every device it would have to check", async () => {
    await remote.stop()
    nodesOut = undefined
    remote = makeRemote(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
    base = `http://127.0.0.1:${(await remote.start()).port}`
    const response = await fetch(`${base}/api/x`)
    expect(response.status).toBe(503)
    expect(response.headers.get("set-cookie")).toBeNull()
    expect(seen).toHaveLength(0)
    nodesOut = []
    clock += 11_000
    expect(await status("/api/x")).toBe(200)
  })

  test("a sign-out that could not be saved still holds in this window", async () => {
    const { cookie } = await pairDevice()
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      ...doubles(),
      signedOutNodes: { load: () => [], save: () => false },
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
    expect(await status("/api/x", { headers: { cookie } })).toBe(200)
    expect(remote.signOut(remote.state()!.devices[0]!.id)).toBe(false)
    clock += 11_000
    expect(await status("/api/x", { headers: { cookie } })).toBe(403)
    expect(await status("/api/x")).toBe(403)
  })

  test("sign out every device: every node stays out until allowed", async () => {
    const { cookie } = await pairDevice()
    expect(remote.revoke()).toBe(true)
    expect(saved).toHaveLength(0)
    expect(await status("/api/x", { headers: { cookie } })).toBe(403)
    expect(await status("/api/x")).toBe(403)
    // A device of the account that never signed in before is let in.
    who = { kind: "owner", node: "nNEWCNTRL", name: "ipad (iOS)" }
    await remote.stop()
    base = `http://127.0.0.1:${(await remote.start()).port}`
    expect(await status("/api/x")).toBe(200)
  })

  test("a device unused for 30 days loses its sign-in and is issued a new one", async () => {
    const { cookie } = await pairDevice()
    const old = saved[0]!.hash
    clock += 31 * 24 * 60 * 60 * 1000
    const response = await fetch(`${base}/api/x`, { headers: { cookie } })
    expect(response.status).toBe(200)
    expect(response.headers.get("set-cookie")).toContain("localcode_remote=")
    expect(saved.some((device) => device.hash === old)).toBe(false)
  })
})

describe("requests", () => {
  test("an owner device reaches the server with injected credentials and never sees them", async () => {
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
    const before = seen.length
    const host = new URL(base).host
    for (const target of [`http://${host}/api/x`, "//api/x", "/api\\x", "*"]) {
      const reply = await rawRequest(`GET ${target} HTTP/1.1\r\nHost: ${host}\r\nCookie: ${cookie}\r\n\r\n`)
      expect(reply.slice(0, 12)).not.toBe("HTTP/1.1 200")
    }
    expect(seen).toHaveLength(before)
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

  test("the phone gets a self-removing service worker; signing in never clears site data (it would drop the cookie)", async () => {
    const sw = await fetch(`${base}/sw.js`)
    expect(await sw.text()).toContain("unregister")
    const { response } = await pairDevice()
    expect(response.headers.get("clear-site-data")).toBeNull()
  })

  test("icons and the manifest load without issuing a sign-in", async () => {
    for (const path of ["/icons/prod/apple-touch-icon.png", "/favicon.ico", "/site.webmanifest"]) {
      const response = await fetch(`${base}${path}`)
      expect(response.status).toBe(200)
      expect(response.headers.get("set-cookie")).toBeNull()
    }
    expect(saved).toHaveLength(0)
  })

  test("an unreadable device store is never written back as empty", async () => {
    const { cookie } = await pairDevice()
    const real = saved
    let reads = 0
    const flaky = RemoteAccess.make({
      target: base,
      ...doubles(),
      store: { load: () => (reads++ === 0 ? real : undefined), save: (list) => void (saved = [...list]) },
    })
    flaky.revoke()
    expect(saved).toEqual(real)
    expect(cookie).toBeTruthy()
  })

  test("a store that cannot be written never signs a device out on refresh", async () => {
    await remote.stop()
    const broken = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      ...doubles(),
      store: { load: () => [], save: () => false },
    })
    const b = `http://127.0.0.1:${(await broken.start()).port}`
    const cookie = ((await fetch(`${b}/`)).headers.get("set-cookie") ?? "").split(";")[0]!
    expect(cookie).toContain("localcode_remote=")
    for (const step of [0, 11_000, 61_000, 3_600_000]) {
      clock += step
      const response = await fetch(`${b}/api/x`, { headers: { cookie } })
      expect(response.status).toBe(200)
      expect(response.headers.get("set-cookie")).toBeNull()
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

  test("a cookie tossed in from another port is never taken as this device", async () => {
    const { cookie } = await pairDevice()
    const both = await fetch(`${base}/api/x`, { headers: { cookie: `localcode_remote=forged; ${cookie}` } })
    expect(both.status).toBe(200)
    expect(both.headers.get("set-cookie")).toBeNull()
    const forged = await fetch(`${base}/api/x`, { headers: { cookie: "localcode_remote=forged" } })
    expect(forged.headers.get("set-cookie")!.split(";")[0]).not.toBe("localcode_remote=forged")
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

  test("an owner device reads status; the token is added Mac-side and none of the phone's headers pass", async () => {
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

  test("another account's request never reaches the supervisor", async () => {
    who = { kind: "other" }
    expect((await fetch(`${base}/localcode/status`)).status).toBe(403)
    expect((await post("", "/localcode/select", "{}")).status).toBe(403)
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

  test("sessionPath is the web app's own session URL: base64url of the origin, no padding", () => {
    const origin = "http://100.101.102.103:4097"
    const path = RemoteAccess.sessionPath(origin, "ses_AbC123")
    const [, server, key, session, id] = path.split("/")
    expect(server).toBe("server")
    expect(session).toBe("session")
    expect(id).toBe("ses_AbC123")
    expect(key).not.toMatch(/[=+/]/)
    expect(Buffer.from(key!, "base64url").toString()).toBe(origin)
    // The app's base64Encode: btoa, then + to -, / to _, padding dropped.
    expect(key).toBe(btoa(origin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, ""))
  })

  test("openTarget takes session IDs exactly as written, and nothing else", () => {
    expect(RemoteAccess.openTarget("/localcode/open/ses_AbC-123")).toBe("ses_AbC-123")
    expect(RemoteAccess.openTarget("/localcode/open/")).toBeUndefined()
    expect(RemoteAccess.openTarget("/localcode/open/a/b")).toBeUndefined()
    expect(RemoteAccess.openTarget("/localcode/open/..%2fx")).toBeUndefined()
    expect(RemoteAccess.openTarget("/localcode/open/a.b")).toBeUndefined()
    expect(RemoteAccess.openTarget("/localcode/open/" + "a".repeat(129))).toBeUndefined()
    expect(RemoteAccess.openTarget("/LOCALCODE/open/ses_1")).toBeUndefined()
  })

  test("a chat link signs a new owner device in and lands on that chat, before the app has loaded", async () => {
    // First visit: no cookie, straight from the camera (Sec-Fetch-Site: none).
    const response = await fetch(`${base}/localcode/open/ses_AbC123`, {
      redirect: "manual",
      headers: { "user-agent": IPHONE, "sec-fetch-site": "none" },
    })
    expect(response.status).toBe(303)
    const location = response.headers.get("location")!
    expect(location).toBe(RemoteAccess.sessionPath(base, "ses_AbC123"))
    expect(response.headers.get("set-cookie")).toContain("localcode_remote=")
    expect(saved).toHaveLength(1)
    // Nothing reached the server for the redirect itself.
    expect(seen).toHaveLength(0)
    // Following it with the cookie: the app's page for that path, unchanged (the server serves the app for any path).
    const cookie = response.headers.get("set-cookie")!.split(";")[0]!
    const page = await fetch(`${base}${location}`, { headers: { cookie, "user-agent": IPHONE } })
    expect(page.status).toBe(200)
    expect(page.headers.get("set-cookie")).toBeNull()
    expect(seen.at(-1)?.url).toBe(location)
    // A direct session URL also works on first visit without any redirect to the home screen.
    seen = []
    const direct = await fetch(`${base}${location}`, { redirect: "manual", headers: { "user-agent": IPHONE } })
    expect(direct.status).toBe(200)
    expect(seen.at(-1)?.url).toBe(location)
  })

  test("a chat link from another account or a signed-out device opens nothing", async () => {
    who = { kind: "other" }
    await remote.stop()
    base = `http://127.0.0.1:${(await remote.start()).port}`
    const response = await fetch(`${base}/localcode/open/ses_AbC123`, { redirect: "manual" })
    expect(response.status).toBe(403)
    expect(response.headers.get("location")).toBeNull()
  })

  test("a chat link is only followed for GET, and only same-origin or typed", async () => {
    expect(await status("/localcode/open/ses_1", { method: "POST", redirect: "manual", headers: { origin: base } })).not.toBe(303)
    expect(await status("/localcode/open/ses_1", { redirect: "manual", headers: { "sec-fetch-site": "cross-site" } })).toBe(403)
  })
})

describe("the phone lands in the chat open on the Mac", () => {
  test("open=current reports the Mac's chat to owner devices only", async () => {
    const { cookie } = await pairDevice()
    who = { kind: "other" }
    await remote.stop()
    base = `http://127.0.0.1:${(await remote.start()).port}`
    expect((await fetch(`${base}/localcode/current`)).status).toBe(403)
    who = OWNER
    await remote.stop()
    base = `http://127.0.0.1:${(await remote.start()).port}`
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
      ...doubles(),
      settings: {
        get: async () => stored,
        set: async (change) => (stored = { ...stored, ...change }),
      },
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
  })

  test("only the four switches, with exact types, from an owner device on the same origin", async () => {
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
      ...doubles(),
      settings: { get: async () => stored, set: async (change) => (stored = { ...stored, ...change }) },
      liveFrame: async () => (captures++, frame),
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
  })

  test("an owner device gets a JPEG only while Experimental features is on, and plain-English errors", async () => {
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
  test("a Keychain that cannot be read during sign-out does not bring the device back", async () => {
    const { cookie } = await pairDevice()
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(200)
    const before = [...saved]
    // The Keychain is locked: reads fail, nothing can be written.
    let locked = true
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      ...doubles(),
      store: { load: () => (locked ? undefined : before), save: () => false },
    })
    base = `http://127.0.0.1:${(await remote.start()).port}`
    // Nothing could be read, so this window knows the device only from its requests.
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(200)
    expect(remote.revoke()).toBe(true)
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(403)
    // The Keychain unlocks still holding the old list, and the refresh interval passes.
    locked = false
    clock += 11_000
    expect((await fetch(`${base}/api/x`, { headers: { cookie } })).status).toBe(403)
    // Allowed again on the Mac, it signs in afresh; the old sign-in stays dead.
    remote.allow(OWNER.node)
    const fresh = await fetch(`${base}/api/x`, { headers: { cookie } })
    expect(fresh.status).toBe(200)
    expect(fresh.headers.get("set-cookie")!.split(";")[0]).not.toBe(cookie)
  })

  test("a sign-out that cannot be saved anywhere says so", async () => {
    await pairDevice()
    await remote.stop()
    remote = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      ...doubles(),
      store: { load: () => undefined, save: () => false },
      signOuts: { load: () => 0, save: () => false },
      signedOutNodes: { load: () => [], save: () => false },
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

// The real store (Keychain) is a `security` process per call: the proxy must never wait for it while serving.
describe("a store read and written in the background", () => {
  function slowStore() {
    const calls = { syncLoads: 0, asyncLoads: 0, asyncSaves: 0 }
    let release: (() => void)[] = []
    const gate = () => new Promise<void>((resolve) => release.push(resolve))
    const store: RemoteAccess.DeviceStore = {
      load: () => (calls.syncLoads++, saved),
      save: (list) => void (saved = [...list]),
      loadAsync: async () => {
        calls.asyncLoads++
        await gate()
        return saved
      },
      saveAsync: async (list) => {
        calls.asyncSaves++
        await gate()
        saved = [...list]
        return true
      },
    }
    const open = async () => {
      for (let i = 0; i < 20; i++) {
        const now = release
        release = []
        for (const resolve of now) resolve()
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
    }
    return { store, calls, open }
  }

  test("a sign-in works at once and is saved in the background; the periodic re-read never blocks", async () => {
    await remote.stop()
    const slow = slowStore()
    const host = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      ...doubles(),
      store: slow.store,
      lockAsync: (fn) => fn(),
    })
    const b = `http://127.0.0.1:${(await host.start()).port}`
    const loadsAtStart = slow.calls.syncLoads
    const cookie = ((await fetch(`${b}/`)).headers.get("set-cookie") ?? "").split(";")[0]!
    expect(cookie).toContain("localcode_remote=")
    // Not saved yet (the Keychain call is still running), yet the device is let in.
    expect(saved).toHaveLength(0)
    expect((await fetch(`${b}/api/x`, { headers: { cookie } })).status).toBe(200)
    await slow.open()
    expect(saved).toHaveLength(1)
    // Past the re-read interval: the request is answered while the read is still waiting on the store.
    clock += 11_000
    expect((await fetch(`${b}/api/x`, { headers: { cookie } })).status).toBe(200)
    expect(slow.calls.asyncLoads).toBeGreaterThan(0)
    await slow.open()
    expect(slow.calls.syncLoads).toBe(loadsAtStart)
    expect((await fetch(`${b}/api/x`, { headers: { cookie } })).status).toBe(200)
    await host.stop()
  })

  test("a sign-out made while a background save runs is not undone by it", async () => {
    await remote.stop()
    const slow = slowStore()
    const host = RemoteAccess.make({
      target: `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`,
      authorization: AUTH,
      ...doubles(),
      store: slow.store,
      lockAsync: (fn) => fn(),
    })
    const b = `http://127.0.0.1:${(await host.start()).port}`
    const first = ((await fetch(`${b}/`)).headers.get("set-cookie") ?? "").split(";")[0]!
    await slow.open()
    expect(saved).toHaveLength(1)
    // A second browser signs in; its save is still on its way when the owner signs every device out.
    const second = ((await fetch(`${b}/`, { headers: { "user-agent": IPHONE } })).headers.get("set-cookie") ?? "").split(";")[0]!
    expect(second).toContain("localcode_remote=")
    host.revoke()
    await slow.open()
    expect(saved.filter((device) => device.created > signedOut)).toHaveLength(0)
    expect((await fetch(`${b}/api/x`, { headers: { cookie: first } })).status).not.toBe(200)
    expect((await fetch(`${b}/api/x`, { headers: { cookie: second } })).status).not.toBe(200)
    await host.stop()
  })
})
