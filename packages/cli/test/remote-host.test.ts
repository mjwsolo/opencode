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
let nodesOut: RemoteAccess.SignedOutNode[] = []
let addresses: RemoteAccess.Address[] = []
let lines: string[] = []

function makeRemote(target: string) {
  return RemoteAccess.make({
    target,
    authorization: RemoteAccess.basicAuthorization({ username: "opencode", password: "secret" }),
    store: { load: () => saved, save: (list) => void (saved = [...list]) },
    signOuts: { load: () => signedOut, save: (at) => ((signedOut = at), true) },
    discover: () => addresses,
    signedOutNodes: { load: () => [...nodesOut], save: (list) => ((nodesOut = [...list]), true) },
    identify: async () => ({ kind: "owner", node: "nPHONE1CNTRL", name: "iphone (iOS)" }),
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
  nodesOut = []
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

// A phone of the owner's Tailscale account opening the link: it is simply let in.
async function phoneOpens(link: string) {
  return fetch(link, { redirect: "manual", headers: { "user-agent": IPHONE } })
}

describe("host control socket", () => {
  test("is owner-only and shares at launch", async () => {
    expect(statSync(socket).mode & 0o777).toBe(0o600)
    expect(statSync(path.dirname(socket)).mode & 0o777).toBe(0o700)
    const [state] = await ask({ op: "state" })
    expect(state.port).toBeGreaterThan(0)
    expect(state.addresses).toEqual([{ kind: "tailscale", host: "127.0.0.1" }])
    expect(state.devices).toEqual([])
    expect(state.signedOut).toEqual([])
    expect(state.problem).toBeUndefined()
    expect(lines.some((line) => line.startsWith("sharing on http://127.0.0.1:"))).toBe(true)
  })

  test("link returns the address to open and a terminal QR code", async () => {
    const [state, link] = await ask({ op: "state" }, { op: "link" })
    expect(link.link).toBe(`http://127.0.0.1:${state.port}/`)
    expect(link.qr.split("\n").length).toBeGreaterThan(10)
    expect(link.qr).toMatch(/^[▀▄█ \n]+$/)
  })

  test("an owner device opens the link with no pairing and shows up as a device", async () => {
    const [link] = await ask({ op: "link" })
    const response = await phoneOpens(link.link)
    expect(response.status).toBe(200)
    expect(response.headers.get("set-cookie")).toContain("localcode_remote=")
    const [state] = await ask({ op: "state" })
    expect(state.devices.map((d: any) => d.name)).toEqual(["iphone (iOS), Safari"])
    expect(state.devices[0].hash).toBeUndefined()
    expect(state.devices[0].node).toBeUndefined()
  })

  test("signout keeps a device out until allow lets it in again; revoke signs every device out", async () => {
    const [link] = await ask({ op: "link" })
    await phoneOpens(link.link)
    const [state] = await ask({ op: "state" })
    expect(await ask({ op: "signout", id: state.devices[0].id })).toEqual([{ ok: true }])
    const [after] = await ask({ op: "state" })
    expect(after.devices).toEqual([])
    expect(after.signedOut.map((d: any) => d.node)).toEqual(["nPHONE1CNTRL"])
    expect((await phoneOpens(link.link)).status).toBe(403)
    expect(await ask({ op: "signout", id: "nope" })).toEqual([{ ok: false }])

    expect(await ask({ op: "allow", node: "nPHONE1CNTRL" })).toEqual([{ ok: true }])
    expect((await ask({ op: "state" }))[0].signedOut).toEqual([])
    expect((await phoneOpens(link.link)).status).toBe(200)

    expect(await ask({ op: "revoke" })).toEqual([{ ok: true }])
    const [revoked] = await ask({ op: "state" })
    expect(revoked.devices).toEqual([])
    expect(revoked.signedOut).toHaveLength(1)
    expect((await phoneOpens(link.link)).status).toBe(403)
  })

  test("there is nothing to pair: the old pairing ops are unknown", async () => {
    const replies = await ask({ op: "pair" }, { op: "approve", digits: "123456" }, { op: "deny", id: "x" })
    for (const reply of replies) expect(reply.error).toContain("unknown op")
  })

  test("unknown ops, bad JSON and bad arguments get an error, and the connection stays usable", async () => {
    const replies = await ask(
      { op: "launch-missiles" },
      "not json",
      [1, 2],
      { op: "signout", id: 123456 },
      { op: "allow" },
      { op: "state" },
    )
    expect(replies[0].error).toContain("unknown op")
    expect(replies[1].error).toBeString()
    expect(replies[2].error).toBeString()
    expect(replies[3].error).toBeString()
    expect(replies[4].error).toBeString()
    expect(replies[5].port).toBeGreaterThan(0)
  })

  test("without Tailscale it reports the problem, has no link, and starts once Tailscale is back", async () => {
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
    const [state, link] = await ask({ op: "state" }, { op: "link" })
    expect(state.problem).toBe("no-tailscale")
    expect(state.port).toBe(0)
    expect(link.error).toContain("not sharing")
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
