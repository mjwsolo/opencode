export * as RemoteAccess from "./remote-access"

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

// LocalCode's phone access ("/remote"). Security model:
// - The TUI's server stays on 127.0.0.1 with its own random password. That password never leaves this process: this
//   proxy authenticates the phone itself and adds the server's credentials to each forwarded request.
// - Nothing listens off localhost until the user turns sharing on, and then only on the chosen interfaces' own
//   addresses (Tailscale and, if the user opts in, the Wi-Fi/Ethernet address), never 0.0.0.0. Sharing ends with the TUI.
// - Tailscale is the default path: WireGuard encrypts the traffic and only the user's own tailnet devices can reach the
//   address. The LAN path is plain HTTP, so it is opt-in per sharing session and labelled as for a trusted network.
// - A phone signs in with a one-time pairing code (128-bit, 5 minutes, single use) and receives a per-device token
//   (256-bit) in an HttpOnly, SameSite=Strict cookie. Only the token's SHA-256 is stored, in the macOS Keychain
//   (a 0600 file elsewhere). A sign-in only works over the path it was made on: one made over Tailscale is kept and
//   refused on the LAN; one made over the plain-HTTP LAN is never stored and ends when sharing stops, so a cookie
//   sniffed on Wi-Fi is worth at most the rest of that sharing session. Revoking drops a device's open connections.
// - Every request must name a host this proxy serves (DNS rebinding), state-changing requests must come from that
//   same origin (CSRF), responses carry no-referrer / no-framing headers, and websocket upgrades are refused.
// - The phone may only fetch from this Mac: every response's Content-Security-Policy is tightened so scripts, images,
//   fonts and requests are same-origin only. The upstream web app has a few background fetches (changelog, theme
//   catalogue, contributor list, remote favicons); the browser blocks them all. Links the user taps still open.

export type Address = {
  readonly kind: "tailscale" | "lan" | "bonjour"
  readonly host: string
}

export type Device = {
  readonly id: string
  readonly name: string
  readonly created: number
  /** The path it paired over; its sign-in only works over that path. */
  readonly via: "tailscale" | "lan"
}

export type State = {
  readonly port: number
  readonly lan: boolean
  readonly addresses: ReadonlyArray<Address>
  readonly devices: ReadonlyArray<Device>
}

export type StoredDevice = Device & { readonly hash: string }

const PREFERRED_PORT = 4097
const PAIRING_TTL_MS = 5 * 60 * 1000
const MAX_PAIRING_FAILURES = 20
const COOKIE = "localcode_remote"
const COOKIE_MAX_AGE = 60 * 60 * 24 * 90
const KEYCHAIN_SERVICE = "LocalCode Remote"
const KEYCHAIN_ACCOUNT = "devices"

const SECURITY_HEADERS = {
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=()",
}

// Directives replaced on every forwarded response; script-src is kept, because it carries the hash of the app's
// inline theme script.
const LOCKED_DIRECTIVES: Record<string, string> = {
  "default-src": "'self'",
  "connect-src": "'self'",
  "img-src": "'self' data: blob:",
  "media-src": "'self' data: blob:",
  "font-src": "'self' data:",
  "worker-src": "'self'",
  "manifest-src": "'self'",
  "frame-src": "'none'",
  "object-src": "'none'",
  "frame-ancestors": "'none'",
  "base-uri": "'self'",
  "form-action": "'self'",
}

export function lockPolicy(policy: string | undefined) {
  const directives = new Map<string, string>()
  for (const part of (policy ?? "").split(";")) {
    const [name, ...values] = part.trim().split(/\s+/)
    if (name) directives.set(name.toLowerCase(), values.join(" "))
  }
  const script = directives.get("script-src") ?? "'self'"
  const style = directives.get("style-src") ?? "'self' 'unsafe-inline'"
  // Only same-origin scripts, plus whatever hashes the server pinned; no remote origins or wildcards survive.
  const sameOrigin = (value: string) =>
    value
      .split(" ")
      .filter((token) => token.startsWith("'") && token !== "'unsafe-eval'")
      .join(" ") || "'self'"
  const out = { ...LOCKED_DIRECTIVES, "script-src": sameOrigin(script), "style-src": sameOrigin(style) }
  return Object.entries(out)
    .map(([name, value]) => `${name} ${value}`)
    .join("; ")
}

export function make(input: {
  readonly target: string
  readonly authorization?: string
  /** Tests only: where devices are kept and which addresses exist. */
  readonly store?: DeviceStore
  readonly discover?: () => ReadonlyArray<Address>
  readonly notify?: (message: string) => void
}) {
  const pairedListeners = new Set<(device: Device) => void>()
  const upstream = new URL(input.target)
  const store = input.store ?? deviceStore()
  const discover = input.discover ?? addresses
  // Kept devices (Tailscale) plus this sharing session's LAN devices, which are never written anywhere.
  let devices: StoredDevice[] = store.load().filter((device) => device.via === "tailscale")
  const persist = () => store.save(devices.filter((device) => device.via === "tailscale"))
  let listeners: http.Server[] = []
  let bound: { port: number; lan: boolean; hosts: ReadonlySet<string>; addresses: ReadonlyArray<Address> } | undefined
  let pairing: { hash: Buffer; expires: number } | undefined
  let failures = 0
  let keepAwake: ChildProcess | undefined
  const sockets = new Map<string, Set<import("node:net").Socket>>()

  const findDevice = (token: string | undefined, via: Device["via"]) => {
    if (!token) return undefined
    const hash = sha256(token)
    return devices.find((device) => device.via === via && safeEqual(Buffer.from(device.hash, "hex"), hash))
  }
  const transport = (req: http.IncomingMessage): Device["via"] =>
    isTailscale(req.socket.localAddress?.replace(/^::ffff:/, "") ?? "") ? "tailscale" : "lan"

  const respond = (res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
      ...headers,
    })
    res.end(body)
  }

  const redeem = (req: http.IncomingMessage, res: http.ServerResponse, code: string) => {
    const current = pairing
    const valid =
      current !== undefined &&
      failures < MAX_PAIRING_FAILURES &&
      Date.now() < current.expires &&
      safeEqual(sha256(code), current.hash)
    if (!valid) {
      failures++
      return respond(res, 403, page("This link has expired or was already used", "Type /remote in LocalCode on your Mac and scan the new code."))
    }
    pairing = undefined
    const token = randomBytes(32).toString("base64url")
    const via = transport(req)
    const device: StoredDevice = {
      id: randomBytes(6).toString("hex"),
      name: deviceName(req.headers["user-agent"]),
      created: Date.now(),
      via,
      hash: sha256(token).toString("hex"),
    }
    devices = [...devices, device]
    persist()
    for (const listener of pairedListeners) listener(publicDevice(device))
    ;(input.notify ?? notify)(`${device.name} can now control LocalCode on this Mac.`)
    respond(res, 303, "", {
      location: "/",
      // A LAN sign-in is a session cookie: it is useless after sharing stops anyway.
      "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict${via === "tailscale" ? `; Max-Age=${COOKIE_MAX_AGE}` : ""}`,
    })
  }

  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (!bound || !bound.hosts.has((req.headers.host ?? "").toLowerCase()))
      return respond(res, 421, page("Wrong address", "Open the link shown by /remote."))
    const url = new URL(req.url ?? "/", `http://${req.headers.host}`)
    const connect = url.pathname.match(/^\/auth\/connect\/([A-Za-z0-9_-]{8,64})$/)
    if (connect && (req.method === "GET" || req.method === "HEAD")) return redeem(req, res, connect[1]!)
    const device = findDevice(cookie(req.headers.cookie, COOKIE), transport(req))
    if (!device)
      return respond(
        res,
        401,
        page("Not paired", "Type /remote in LocalCode on your Mac, then scan the code with your iPhone camera."),
      )
    const method = req.method ?? "GET"
    if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
      const origin = req.headers.origin
      if (origin !== `http://${req.headers.host}`) return respond(res, 403, page("Blocked", "Cross-site request."))
    }
    // Pairing other devices stays on the Mac.
    if (url.pathname.startsWith("/auth/") || url.pathname === "/api/server/pair")
      return respond(res, 403, page("Blocked", "Pair new devices from the Mac."))

    const headers: http.OutgoingHttpHeaders = { ...req.headers }
    delete headers.cookie
    delete headers.authorization
    delete headers["proxy-authorization"]
    headers.host = upstream.host
    if (headers.origin) headers.origin = upstream.origin
    if (input.authorization) headers.authorization = input.authorization
    const forward = http.request(
      { host: upstream.hostname, port: upstream.port, method, path: url.pathname + url.search, headers },
      (reply) => {
        const out: http.OutgoingHttpHeaders = { ...reply.headers, ...SECURITY_HEADERS }
        out["content-security-policy"] = lockPolicy(reply.headers["content-security-policy"] as string | undefined)
        delete out["content-security-policy-report-only"]
        delete out["www-authenticate"]
        delete out["access-control-allow-origin"]
        delete out["access-control-allow-credentials"]
        res.writeHead(reply.statusCode ?? 502, out)
        reply.pipe(res)
      },
    )
    track(device.id, req.socket)
    forward.on("error", () => (res.headersSent ? res.destroy() : respond(res, 502, page("LocalCode is not responding", ""))))
    req.pipe(forward)
  }

  const track = (id: string, socket: import("node:net").Socket) => {
    const set = sockets.get(id) ?? new Set()
    if (set.has(socket)) return
    set.add(socket)
    sockets.set(id, set)
    socket.once("close", () => set.delete(socket))
  }

  const listenOn = (host: string, port: number) =>
    new Promise<http.Server>((resolve, reject) => {
      const server = http.createServer(handle)
      server.headersTimeout = 15_000
      server.requestTimeout = 0 // the event stream is long-lived
      server.on("upgrade", (_req, socket) => socket.destroy())
      server.once("error", reject)
      server.listen({ host, port, exclusive: true }, () => {
        server.off("error", reject)
        resolve(server)
      })
    })

  const closeListeners = async () => {
    const current = listeners
    listeners = []
    await Promise.all(
      current.map(
        (server) =>
          new Promise<void>((resolve) => {
            server.closeAllConnections()
            server.close(() => resolve())
          }),
      ),
    )
  }

  const bind = async (lan: boolean) => {
    const all = discover()
    const chosen = all.filter((address) => address.kind === "tailscale" || (lan && address.kind !== "tailscale"))
    const ips = [...new Set(chosen.filter((address) => address.kind !== "bonjour").map((address) => address.host))]
    await closeListeners()
    if (ips.length === 0) {
      bound = { port: 0, lan, hosts: new Set(), addresses: [] }
      return
    }
    const tryPort = async (port: number) => {
      const opened: http.Server[] = []
      try {
        for (const ip of ips) {
          const server = await listenOn(ip, port)
          opened.push(server)
          port = (server.address() as import("node:net").AddressInfo).port
        }
        return { opened, port }
      } catch (error) {
        for (const server of opened) server.close()
        throw error
      }
    }
    const result = await tryPort(PREFERRED_PORT).catch(() => tryPort(0))
    listeners = result.opened
    bound = {
      port: result.port,
      lan,
      addresses: chosen,
      hosts: new Set(chosen.map((address) => `${address.host}:${result.port}`.toLowerCase())),
    }
  }

  const state = (): State | undefined =>
    bound
      ? { port: bound.port, lan: bound.lan, addresses: bound.addresses, devices: devices.map(publicDevice) }
      : undefined

  return {
    state,
    onPaired: (listener: (device: Device) => void) => {
      pairedListeners.add(listener)
      return () => void pairedListeners.delete(listener)
    },
    start: async (options: { lan: boolean }) => {
      const current = discover()
      const same =
        bound !== undefined &&
        bound.lan === options.lan &&
        listeners.length > 0 &&
        current
          .filter((address) => address.kind === "tailscale" || (options.lan && address.kind !== "tailscale"))
          .every((address) => bound!.hosts.has(`${address.host}:${bound!.port}`.toLowerCase()))
      if (!same) await bind(options.lan)
      // Keep the Mac from idle-sleeping while a phone may be driving it; ends with sharing or this process.
      if (!keepAwake && process.platform === "darwin" && listeners.length > 0)
        keepAwake = spawn("/usr/bin/caffeinate", ["-i", "-w", String(process.pid)], { stdio: "ignore" })
      return state()!
    },
    pair: () => {
      const code = randomBytes(16).toString("base64url")
      pairing = { hash: sha256(code), expires: Date.now() + PAIRING_TTL_MS }
      failures = 0
      return { code, expiresIn: PAIRING_TTL_MS / 1000 }
    },
    revoke: (id?: string) => {
      const removed = devices.filter((device) => id === undefined || device.id === id)
      devices = devices.filter((device) => id !== undefined && device.id !== id)
      persist()
      for (const device of removed) {
        for (const socket of sockets.get(device.id) ?? []) socket.destroy()
        sockets.delete(device.id)
      }
    },
    stop: async () => {
      pairing = undefined
      bound = undefined
      for (const device of devices.filter((item) => item.via === "lan"))
        for (const socket of sockets.get(device.id) ?? []) socket.destroy()
      devices = devices.filter((device) => device.via === "tailscale")
      keepAwake?.kill()
      keepAwake = undefined
      await closeListeners()
      sockets.clear()
    },
  }
}

export type Host = ReturnType<typeof make>

export function basicAuthorization(auth: { readonly username: string; readonly password: string } | undefined) {
  return auth ? `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` : undefined
}

// Every address a phone could reach this machine on, best first: Tailscale works from anywhere and is encrypted, a
// private LAN address works on the same Wi-Fi, and the Bonjour name survives a DHCP address change.
export function addresses(): ReadonlyArray<Address> {
  const found: Address[] = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.internal || entry.family !== "IPv4") continue
      if (isTailscale(entry.address)) found.push({ kind: "tailscale", host: entry.address })
      else if (isPrivate(entry.address)) found.push({ kind: "lan", host: entry.address })
    }
  }
  const name = bonjourName()
  if (name && found.some((address) => address.kind === "lan")) found.push({ kind: "bonjour", host: name })
  const rank = { tailscale: 0, lan: 1, bonjour: 2 } as const
  return found
    .filter((item, index) => found.findIndex((other) => other.host === item.host) === index)
    .sort((a, b) => rank[a.kind] - rank[b.kind])
}

function bonjourName() {
  if (process.platform === "darwin") {
    try {
      const name = execFileSync("/usr/sbin/scutil", ["--get", "LocalHostName"], { encoding: "utf8", timeout: 2000 })
      if (name.trim()) return `${name.trim().toLowerCase()}.local`
    } catch {}
  }
  const host = os.hostname().toLowerCase()
  return host.endsWith(".local") ? host : undefined
}

function octets(address: string) {
  return address.split(".").map(Number)
}

export function isTailscale(address: string) {
  const [a, b] = octets(address)
  return a === 100 && b !== undefined && b >= 64 && b <= 127
}

export function isPrivate(address: string) {
  const [a, b] = octets(address)
  if (a === 10) return true
  if (a === 192 && b === 168) return true
  return a === 172 && b !== undefined && b >= 16 && b <= 31
}

export function deviceName(agent: string | undefined) {
  const ua = agent ?? ""
  const device = /iPhone/.test(ua)
    ? "iPhone"
    : /iPad/.test(ua)
      ? "iPad"
      : /Android/.test(ua)
        ? "Android phone"
        : /Macintosh/.test(ua)
          ? "Mac"
          : "Browser"
  const browser = /CriOS|Chrome/.test(ua) ? "Chrome" : /FxiOS|Firefox/.test(ua) ? "Firefox" : /Safari/.test(ua) ? "Safari" : ""
  return browser ? `${device} (${browser})` : device
}

export function cookie(header: string | undefined, name: string) {
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=")
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim()
  }
  return undefined
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest()
}

function safeEqual(a: Buffer, b: Buffer) {
  return a.length === b.length && timingSafeEqual(a, b)
}

function publicDevice(device: StoredDevice): Device {
  return { id: device.id, name: device.name, created: device.created, via: device.via }
}

function page(title: string, body: string) {
  const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>LocalCode</title><style>body{font:17px -apple-system,system-ui,sans-serif;background:#0f1113;color:#f2f4f5;margin:0;padding:max(48px,env(safe-area-inset-top)) 24px;}h1{font-size:22px}p{color:#aab}</style></head><body><h1>${escape(title)}</h1><p>${escape(body)}</p></body></html>`
}

// A notification on the Mac for every new device, so a pairing the owner did not make is visible.
function notify(message: string) {
  if (process.platform !== "darwin") return
  const script = `display notification ${JSON.stringify(message)} with title "LocalCode remote control"`
  execFile("/usr/bin/osascript", ["-e", script], { timeout: 5000 }, () => {})
}

export type DeviceStore = {
  readonly load: () => StoredDevice[]
  readonly save: (list: ReadonlyArray<StoredDevice>) => void
}

// Paired devices: only token hashes are stored. macOS keeps them in the login Keychain; elsewhere a 0600 file.
function deviceStore(): DeviceStore {
  const file = path.join(os.homedir(), ".local", "share", "localcode-agent", "remote-devices.json")
  const parse = (text: string): StoredDevice[] => {
    try {
      const value = JSON.parse(text)
      return Array.isArray(value)
        ? value.filter(
            (item) => typeof item?.hash === "string" && /^[0-9a-f]{64}$/.test(item.hash) && item.via === "tailscale",
          )
        : []
    } catch {
      return []
    }
  }
  if (process.platform === "darwin")
    return {
      load: () => {
        try {
          return parse(
            execFileSync("/usr/bin/security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w"], {
              encoding: "utf8",
              timeout: 5000,
              stdio: ["ignore", "pipe", "ignore"],
            }),
          )
        } catch {
          return []
        }
      },
      save: (list: ReadonlyArray<StoredDevice>) => {
        try {
          if (list.length === 0) {
            execFileSync("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT], {
              stdio: "ignore",
              timeout: 5000,
            })
            return
          }
          execFileSync(
            "/usr/bin/security",
            ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", JSON.stringify(list)],
            { stdio: "ignore", timeout: 5000 },
          )
        } catch {}
      },
    }
  return {
    load: () => {
      try {
        return parse(readFileSync(file, "utf8"))
      } catch {
        return []
      }
    },
    save: (list: ReadonlyArray<StoredDevice>) => {
      mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      writeFileSync(file, JSON.stringify(list), { mode: 0o600 })
      chmodSync(file, 0o600)
    },
  }
}
