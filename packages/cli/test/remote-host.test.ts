import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import http from "node:http"
import net from "node:net"
import type { AddressInfo } from "node:net"
import { existsSync, mkdtempSync, statSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { RemoteAccess } from "../src/services/remote-access"
import { RemoteHost } from "../src/services/remote-host"

// Audit log and sign-out file go to a throwaway folder, never the real one in HOME.
process.env.LOCALCODE_AGENT_RUN_DIR = mkdtempSync(path.join(os.tmpdir(), "remote-host-test-"))

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Safari/604.1"

let upstream: http.Server
let remote: RemoteAccess.Host
let host: Awaited<ReturnType<typeof RemoteHost.serve>>
let socket = ""
let saved: RemoteAccess.StoredDevice[] = []
let signedOut = 0
let addresses: RemoteAccess.Address[] = []
let lines: string[] = []

function makeRemote(target: string) {
  return RemoteAccess.make({
    target,
    authorization: RemoteAccess.basicAuthorization({ username: "opencode", password: "secret" }),
    store: { load: () => saved, save: (list) => void (saved = [...list]) },
    signOuts: { load: () => signedOut, save: (at) => ((signedOut = at), true) },
    discover: () => addresses,
    verifyPeer: async () => true,
    tailscaleAvailable: () => true,
    overlap: () => false,
    notify: () => {},
    isLocal: () => false,
    lock: (fn) => fn(),
    log: () => {},
  })
}

beforeEach(async () => {
  saved = []
  signedOut = 0
  lines = []
  addresses = [{ kind: "tailscale", host: "127.0.0.1" }]
  upstream = http.createServer((_req, res) => res.end("{}"))
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve))
  remote = makeRemote(`http://127.0.0.1:${(upstream.address() as AddressInfo).port}`)
  socket = path.join(mkdtempSync(path.join(os.tmpdir(), "remote-host-sock-")), "run", "host.sock")
  host = await RemoteHost.serve({
    remote,
    socket,
    discover: () => addresses,
    log: (line) => void lines.push(line),
    retryMs: 50,
    watchMs: 20,
  })
})

afterEach(async () => {
  await host.close()
  await new Promise<void>((resolve) => upstream.close(() => resolve()))
})

// One connection, one or more requests, one reply line each.
function ask(...requests: unknown[]) {
  return new Promise<any[]>((resolve, reject) => {
    const connection = net.connect(socket)
    let data = ""
    connection.setEncoding("utf8")
    connection.on("connect", () =>
      connection.write(requests.map((r) => (typeof r === "string" ? r : JSON.stringify(r)) + "\n").join("")),
    )
    connection.on("data", (chunk: string) => {
      data += chunk
      const got = data.split("\n").filter(Boolean)
      if (got.length >= requests.length) {
        connection.end()
        resolve(got.map((line) => JSON.parse(line)))
      }
    })
    connection.on("error", reject)
  })
}

// A phone opening the pairing link and reading the six digits off its wait page.
async function phoneRequests(link: string) {
  const first = await fetch(link, { redirect: "manual", headers: { "user-agent": IPHONE } })
  const wait = first.headers.get("location")!
  const base = new URL(link).origin
  const body = await (await fetch(`${base}${wait}`, { redirect: "manual" })).text()
  return { wait, base, digits: body.match(/id="check"[^>]*>(\d{3}) (\d{3})</)!.slice(1).join("") }
}

describe("host control socket", () => {
  test("is owner-only and shares at launch", async () => {
    expect(statSync(socket).mode & 0o777).toBe(0o600)
    expect(statSync(path.dirname(socket)).mode & 0o777).toBe(0o700)
    const [state] = await ask({ op: "state" })
    expect(state.port).toBeGreaterThan(0)
    expect(state.addresses).toEqual([{ kind: "tailscale", host: "127.0.0.1" }])
    expect(state.devices).toEqual([])
    expect(state.requests).toEqual([])
    expect(state.problem).toBeUndefined()
    expect(lines.some((line) => line.startsWith("sharing on http://127.0.0.1:"))).toBe(true)
  })

  test("pair returns the one-time link, a terminal QR code and its lifetime", async () => {
    const [state, pair] = await ask({ op: "state" }, { op: "pair" })
    expect(pair.link).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${state.port}/auth/connect/[A-Za-z0-9_-]{16,64}$`))
    expect(pair.expiresIn).toBe(300)
    expect(pair.qr.split("\n").length).toBeGreaterThan(10)
    expect(pair.qr).toMatch(/^[▀▄█ \n]+$/)
  })

  test("approve: wrong digits are refused, the phone's digits approve it", async () => {
    const [pair] = await ask({ op: "pair" })
    const { wait, base, digits } = await phoneRequests(pair.link)
    const [state] = await ask({ op: "state" })
    expect(state.requests.map((r: any) => r.name)).toEqual(["iPhone (Safari)"])
    const wrong = digits === "000000" ? "111111" : "000000"
    expect(await ask({ op: "approve", digits: wrong })).toEqual([{ result: "wrong" }])
    expect(await ask({ op: "approve", digits })).toEqual([{ result: "approved" }])
    const signedIn = await fetch(`${base}${wait}`, { redirect: "manual" })
    expect(signedIn.status).toBe(303)
    expect(signedIn.headers.get("set-cookie")).toContain("localcode_remote=")
    const [after] = await ask({ op: "state" })
    expect(after.devices.map((d: any) => d.name)).toEqual(["iPhone (Safari)"])
    expect(after.requests).toEqual([])
    expect(after.devices[0].hash).toBeUndefined()
  })

  test("three wrong tries deny every waiting request", async () => {
    const [pair] = await ask({ op: "pair" })
    await phoneRequests(pair.link)
    const replies = await ask(
      { op: "approve", digits: "abc" },
      { op: "approve", digits: "abc" },
      { op: "approve", digits: "abc" },
    )
    expect(replies).toEqual([{ result: "wrong" }, { result: "wrong" }, { result: "denied" }])
    const [state] = await ask({ op: "state" })
    expect(state.requests).toEqual([])
  })

  test("deny drops the request; revoke signs every device out", async () => {
    const [pair] = await ask({ op: "pair" })
    await phoneRequests(pair.link)
    const [state] = await ask({ op: "state" })
    expect(await ask({ op: "deny", id: state.requests[0].id })).toEqual([{ ok: true }])
    expect((await ask({ op: "state" }))[0].requests).toEqual([])

    const [again] = await ask({ op: "pair" })
    const { digits } = await phoneRequests(again.link)
    expect(await ask({ op: "approve", digits })).toEqual([{ result: "approved" }])
    expect(await ask({ op: "revoke" })).toEqual([{ ok: true }])
    expect((await ask({ op: "state" }))[0].devices).toEqual([])
  })

  test("unknown ops, bad JSON and bad arguments get an error, and the connection stays usable", async () => {
    const replies = await ask(
      { op: "launch-missiles" },
      "not json",
      [1, 2],
      { op: "approve", digits: 123456 },
      { op: "deny" },
      { op: "state" },
    )
    expect(replies[0].error).toContain("unknown op")
    expect(replies[1].error).toBeString()
    expect(replies[2].error).toBeString()
    expect(replies[3].error).toBeString()
    expect(replies[4].error).toBeString()
    expect(replies[5].port).toBeGreaterThan(0)
  })

  test("without Tailscale it reports the problem, refuses to pair, and starts once Tailscale is back", async () => {
    await host.close()
    addresses = []
    lines = []
    host = await RemoteHost.serve({
      remote,
      socket,
      discover: () => addresses,
      log: (line) => void lines.push(line),
      retryMs: 50,
      watchMs: 20,
    })
    const [state, pair] = await ask({ op: "state" }, { op: "pair" })
    expect(state.problem).toBe("no-tailscale")
    expect(state.port).toBe(0)
    expect(pair.error).toContain("not sharing")
    addresses = [{ kind: "tailscale", host: "127.0.0.1" }]
    await Bun.sleep(200)
    const [after] = await ask({ op: "state" })
    expect(after.problem).toBeUndefined()
    expect(after.port).toBeGreaterThan(0)
    expect(lines[0]).toContain("control socket")
    expect(lines.filter((line) => line.startsWith("not sharing"))).toHaveLength(1)
    expect(lines.at(-1)).toStartWith("sharing on")
  })

  test("a second host on the same socket is refused; close removes the socket", async () => {
    await expect(RemoteHost.serve({ remote, socket, log: () => {} })).rejects.toThrow("already running")
    await host.close()
    expect(existsSync(socket)).toBe(false)
    expect(await fetch(`http://127.0.0.1:${remote.state()?.port ?? 1}/`).catch(() => "refused")).toBe("refused")
  })
})
