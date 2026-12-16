export * as RemoteAccess from "./remote-access"

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import http from "node:http"
import type { AddressInfo, Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { LiveView } from "./live-view"
import { Tailscale } from "./tailscale"

// LocalCode's phone access ("/remote"). Security model, layer by layer:
//
// 1. Network: Tailscale only. The proxy listens on this Mac's Tailscale address and nowhere else, and only after the
//    owner runs /remote; it closes with sharing or the TUI. WireGuard gives end-to-end encryption, pinned device keys
//    and forward secrecy with no relay of ours. (A plain-HTTP Wi-Fi mode was dropped: an attacker on the Wi-Fi could
//    rewrite the web app in transit, which no cookie or header can prevent.)
// 2. Identity: every request's Tailscale peer must belong to the same Tailscale user as this Mac (`tailscale whois`),
//    checked before any routing, so shared nodes and other tailnet members get nothing. Connections from this Mac's
//    own addresses are refused (a local process would otherwise pass as the owner). Fails closed.
// 3. Pairing: a one-time code (128-bit, 5 minutes, single use, valid only while /remote is open) only files a request.
//    The phone then shows six digits that the owner types on the Mac (numeric comparison, as in Bluetooth pairing), so
//    a code seen in a screenshot, a request from someone else's phone, or a stray keypress cannot approve anything.
// 4. Sign-in: an approved phone gets a per-device 256-bit token in an HttpOnly, SameSite=Strict cookie, bound to that
//    phone's Tailscale address, so a token leaked to another port on this Mac is useless from anywhere else. Only its
//    SHA-256 is stored (macOS Keychain; a 0600 file elsewhere), merged under a lock on every write and re-read every 10 s,
//    so a sign-out in one LocalCode window reaches the others. Unused devices expire after 30 days; signing out drops their
//    open connections.
// 5. The private server keeps its own password, which never leaves this process: the proxy adds it upstream.
// 6. Requests: Host allow-list (DNS rebinding), origin-form paths only, checks on the decoded case-folded path,
//    Fetch Metadata and Origin on top of SameSite (CSRF), hop-by-hop and forwarding headers dropped, websocket
//    upgrades, CONNECT and absolute-form targets refused. Pairing (minting codes), debug dumps, credentials, plugin
//    installs and free-form MCP/config/integration writes are closed to phones.
// What a paired phone can do: everything the owner can do in LocalCode, by design, including running commands and
// writing files through the agent and the terminal. A paired phone is the owner. Signing it out ends its access; it
// does not undo what was done while it was paired. That is why /remote is an experimental feature, off until the
// owner switches it on, and why every pairing needs the six digits typed on this Mac.
// 7. Responses: the server's Content-Security-Policy is only ever tightened, never loosened: fetches, images, fonts and
//    workers are limited to this Mac (blocking the web app's background requests to third parties), and stricter
//    upstream directives such as the `sandbox` on agent-written pages are kept. No upstream cookies or auth
//    challenges, no-referrer, no framing. (A CSP cannot stop a top-level navigation; it limits background traffic.)

export type Address = {
  readonly kind: "tailscale"
  readonly host: string
}

export type Device = {
  readonly id: string
  readonly name: string
  readonly created: number
  readonly lastSeen: number
}

export type PairingRequest = {
  readonly id: string
  readonly name: string
  readonly address: string
}

export type ApproveResult = "approved" | "wrong" | "denied"

export type State = {
  readonly port: number
  readonly addresses: ReadonlyArray<Address>
  readonly devices: ReadonlyArray<Device>
  readonly requests: ReadonlyArray<PairingRequest>
  /** Why sharing cannot start, when it cannot. */
  readonly problem?: "no-tailscale" | "no-tailscale-cli" | "network-overlap"
}

export type StoredDevice = Device & {
  readonly hash: string
  /** The Tailscale address the phone paired from; its sign-in is only honoured from there. */
  readonly peer: string
}

export type DeviceStore = {
  /** undefined when the store could not be read (locked keychain, timeout): never treated as "no devices". */
  readonly load: () => StoredDevice[] | undefined
  /** false when the write did not land; the store is then not trusted for reads either. */
  readonly save: (list: ReadonlyArray<StoredDevice>) => boolean | void
}

const PREFERRED_PORT = 4097
const PAIRING_TTL_MS = 5 * 60 * 1000
const APPROVAL_TTL_MS = 2 * 60 * 1000
const DEVICE_IDLE_MS = 30 * 24 * 60 * 60 * 1000
const LAST_SEEN_WRITE_MS = 60 * 60 * 1000
// Wrong pairing codes from one address before it is refused for the rest of the sharing session. Per address, so one
// noisy peer cannot lock the owner out; the 128-bit code makes guessing hopeless anyway.
const MAX_FAILURES_PER_ADDRESS = 10
const FAILURE_WINDOW_MS = 10 * 60 * 1000
const MAX_WRONG_CHECKS = 3
const STORE_REFRESH_MS = 10 * 1000
const MAX_CONNECTIONS_PER_PEER = 32
const MAX_CONNECTIONS = 256
const COOKIE = "localcode_remote"
const COOKIE_MAX_AGE = 30 * 24 * 60 * 60
const KEYCHAIN_SERVICE = "LocalCode Remote"
const KEYCHAIN_ACCOUNT = "devices"

// Request headers that describe one hop, carry credentials, or could pass as proxy information upstream.
const DROPPED_REQUEST_HEADERS = [
  "connection",
  "keep-alive",
  "proxy-connection",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "x-forwarded-port",
  "x-real-ip",
  "cookie",
  "authorization",
]
const DROPPED_RESPONSE_HEADERS = [
  "content-security-policy-report-only",
  "www-authenticate",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "access-control-allow-headers",
  "access-control-allow-methods",
  "set-cookie",
  "connection",
  "keep-alive",
  "transfer-encoding",
]

const SECURITY_HEADERS = {
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-resource-policy": "same-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), usb=(), payment=()",
}

// Directives replaced on every forwarded response; script-src keeps only same-origin keywords and the hash the server
// pinned for the app's inline theme script.
const LOCKED_DIRECTIVES: Record<string, string> = {
  "default-src": "'self'",
  "connect-src": "'self'",
  "img-src": "'self' data: blob:",
  "media-src": "'self' data: blob:",
  "font-src": "'self' data:",
  "worker-src": "'self'",
  "manifest-src": "'self'",
  "frame-src": "'self'",
  "object-src": "'none'",
  "frame-ancestors": "'none'",
  "base-uri": "'self'",
  "form-action": "'self'",
}

// Endpoints a phone never reaches, on the canonical path: minting pairing codes, debug dumps, credentials, plugin
// installs, adding MCP servers or integrations with free-form commands, and config writes. They keep the phone to what
// LocalCode's own screens offer; they are not a sandbox (a paired phone can run commands through the agent, as the
// owner can). Reads stay open so the app can show them.
const BLOCKED_ANY_METHOD = [
  /^\/auth(\/|$)/,
  /^\/api\/pair(\/|$)/,
  /^\/api\/debug(\/|$)/,
  /^\/api\/experimental\/persistent-pty\/handoff$/,
]
const BLOCKED_WRITES = [
  /^\/api\/credential(\/|$)/,
  /^\/api\/plugin(\/|$)/,
  /^\/api\/experimental\/mcp(\/|$)/,
  /^\/api\/integration(\/|$)/,
  /^\/api\/experimental\/integration(\/|$)/,
  /^\/api\/experimental\/config(\/|$)/,
  /^\/api\/config(\/|$)/,
  // Scheduled runs, saved permission rules, environment changes and session imports: not part of the phone's screens.
  /^\/api\/experimental\/schedule(\/|$)/,
  /^\/api\/permission\/saved(\/|$)/,
  /^\/api\/session\/[^/]+\/environment$/,
  /^\/api\/experimental\/session\/import$/,
]
// Connecting or disconnecting an MCP server that is already configured is a normal action from the phone.
const ALLOWED_WRITES = [/^\/api\/experimental\/mcp\/[^/]+\/(connect|disconnect)$/]

// LocalCode's model manager (the launcher's supervisor) behind /localcode/: models, image support, benchmarks and
// importing MCP servers and skills already on this Mac. Never its port, models folder or voice. The phone never sees the supervisor's token.
// The model server's status, start, stop and API port (/server) too; its API key never leaves the Mac.
const CONTROL_GET =
  /^\/localcode\/(status|catalog|quants|hf\/search|progress|bench|bench\/history|import\/detect|server|plugins|telegram\/status)$/
const CONTROL_POST =
  /^\/localcode\/(select|cancel|vision\/install|plugins\/(?:enable|install|cancel|permissions|remove)|bench|bench\/cancel|bench\/history\/delete|import\/apply|server\/start|server\/stop|server\/port|support\/report|telegram\/(?:setup|off))$/
const CONTROL_BODY_LIMIT = 16 * 1024

/** The session switches the phone can read and change, as /permissions and /skills do on the Mac. */
export type PhoneSettings = {
  readonly sandbox: boolean
  readonly sandbox_network: boolean
  readonly permissions: "prompt" | "autoaccept"
  readonly disabled_skills: ReadonlyArray<string>
  /** Settings > Thinking on the Mac: each model uses its nearest level. */
  readonly reasoning: Thinking
  /** Settings > Use project context: send the project's LOCALCODE.md with every request. */
  readonly project_context: boolean
  /** Settings > Experimental features (experimental.enabled), the one switch for features still being tested. */
  readonly experimental: boolean
}

export const THINKING = ["off", "low", "medium", "high", "max"] as const
export type Thinking = (typeof THINKING)[number]

/** A phone's change to the session switches, or undefined when it is not exactly that shape. */
export function settingsChange(body: unknown): Partial<PhoneSettings> | undefined {
  if (body === null || typeof body !== "object" || Array.isArray(body)) return undefined
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(body)) {
    if (
      (key === "sandbox" || key === "sandbox_network" || key === "project_context" || key === "experimental") &&
      typeof value === "boolean"
    )
      out[key] = value
    else if (key === "permissions" && (value === "prompt" || value === "autoaccept")) out[key] = value
    else if (key === "reasoning" && THINKING.includes(value as Thinking)) out[key] = value
    else if (
      key === "disabled_skills" &&
      Array.isArray(value) &&
      value.length <= 500 &&
      value.every((item) => typeof item === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(item))
    )
      out[key] = [...new Set(value as string[])]
    else return undefined
  }
  return Object.keys(out).length ? (out as Partial<PhoneSettings>) : undefined
}

/** The supervisor path a phone request maps to, or undefined when it is not one LocalCode offers the phone. */
export function controlRoute(canonical: string, method: string, query: string) {
  const allowed = method === "GET" ? CONTROL_GET : method === "POST" ? CONTROL_POST : undefined
  if (!allowed?.test(canonical)) return undefined
  const path = canonical.slice("/localcode".length)
  if (path === "/hf/search") {
    // Hugging Face search runs on the Mac: the phone only sends the words (or a huggingface.co link) to look for.
    const q = (new URLSearchParams(query).get("q") ?? "").trim()
    return q && q.length <= 200 && !/[\u0000-\u001f\u007f]/.test(q) ? `${path}?q=${encodeURIComponent(q)}` : undefined
  }
  if (path !== "/quants") return path
  // The one query LocalCode reads: which model family's versions to list, a Hugging Face repo (hf:owner/repo), or a
  // community model file already in the models folder (file:<name>.gguf).
  const group = new URLSearchParams(query).get("group") ?? ""
  const ok =
    /^[A-Za-z0-9._-]{1,80}$/.test(group) ||
    (/^hf:[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(group) && !group.includes("..")) ||
    (/^file:[A-Za-z0-9][A-Za-z0-9._+-]{0,200}\.gguf$/i.test(group) && !group.includes(".."))
  return ok ? `${path}?group=${encodeURIComponent(group)}` : undefined
}

export function blockedRoute(canonical: string, method: string) {
  if (BLOCKED_ANY_METHOD.some((rule) => rule.test(canonical))) return true
  if (method === "GET" || method === "HEAD") return false
  if (method === "POST" && ALLOWED_WRITES.some((rule) => rule.test(canonical))) return false
  return BLOCKED_WRITES.some((rule) => rule.test(canonical))
}

export function lockPolicy(policy: string | undefined) {
  const upstream = new Map<string, string>()
  for (const part of (policy ?? "").split(";")) {
    const [name, ...values] = part.trim().split(/\s+/)
    if (name) upstream.set(name.toLowerCase(), values.join(" ").trim())
  }
  // Same-origin keywords and pinned hashes only; no hosts, schemes, wildcards, eval or nonces survive.
  const keep = (value: string | undefined) =>
    (value ?? "")
      .split(" ")
      .filter((token) => /^'(self|none|unsafe-inline|wasm-unsafe-eval|sha(256|384|512)-[A-Za-z0-9+/=]+)'$/.test(token))
      .join(" ")
  const fallback = upstream.get("default-src")
  const out: Record<string, string> = { ...LOCKED_DIRECTIVES }
  out["script-src"] = keep(upstream.get("script-src") ?? fallback) || "'self'"
  out["style-src"] = keep(upstream.get("style-src") ?? fallback) || "'self' 'unsafe-inline'"
  // Never loosen: a directive the server set to 'none' (directly or through default-src) stays 'none'.
  for (const name of Object.keys(out)) {
    const value = upstream.get(name) ?? (name.endsWith("-src") && name !== "frame-ancestors" ? fallback : undefined)
    if (value === "'none'") out[name] = "'none'"
  }
  const directives = Object.entries(out).map(([name, value]) => `${name} ${value}`)
  // The server sandboxes agent-written pages and downloads; that sandbox is always kept.
  if (upstream.has("sandbox")) directives.push(`sandbox ${upstream.get("sandbox")}`.trim())
  return directives.join("; ")
}

export function make(input: {
  readonly target: string
  readonly authorization?: string
  /** Tests only. */
  readonly store?: DeviceStore
  /** Tests only: whether another network on this Mac uses Tailscale's address range. */
  readonly overlap?: () => boolean
  /** Tests only: where the last "sign out every device" time is kept, apart from the device list. */
  readonly signOuts?: { readonly load: () => number; readonly save: (at: number) => boolean }
  readonly discover?: () => ReadonlyArray<Address>
  readonly verifyPeer?: (address: string) => Promise<boolean>
  readonly tailscaleAvailable?: () => boolean
  readonly notify?: (message: string) => void
  readonly now?: () => number
  readonly isLocal?: (address: string) => boolean
  readonly lock?: <T>(fn: () => T) => T
  readonly log?: (line: string) => void
  /** LocalCode's supervisor, when the launcher started this UI: its loopback URL and control token. */
  readonly control?: { readonly url: string; readonly token: string }
  /** The Mac's session switches (/permissions, /skills), read and written through LocalCode's own settings file. */
  readonly settings?: {
    readonly get: () => Promise<PhoneSettings>
    readonly set: (change: Partial<PhoneSettings>) => Promise<PhoneSettings>
  }
  /** Tests only: one frame of the Mac's screen for Live view. */
  readonly liveFrame?: () => Promise<LiveView.Frame>
}) {
  const log = input.log ?? auditLog
  const withLock = input.lock ?? fileLock
  const isLocal = input.isLocal ?? ((address: string) => localAddresses().has(address))
  const now = input.now ?? Date.now
  const upstream = new URL(input.target)
  const liveFrame =
    input.liveFrame ??
    LiveView.frames({
      capture: () =>
        LiveView.capture({
          runDir:
            process.env.LOCALCODE_AGENT_RUN_DIR || path.join(os.homedir(), ".local", "share", "localcode-agent", "run"),
        }),
    })
  let currentSession: string | undefined
  const store = input.store ?? deviceStore()
  const discover = input.discover ?? addresses
  const verifyPeer = input.verifyPeer ?? sameTailscaleUser
  const tailscaleAvailable = input.tailscaleAvailable ?? Tailscale.available
  const alert = input.notify ?? notify
  // "Sign out every device" is also kept as a time in its own file, so a device list that could not be rewritten (a
  // locked Keychain, a slow `security`) can never bring a signed-out phone back: anything paired before it is refused.
  const signOuts = input.signOuts ?? signOutFile()
  let signedOutAt = signOuts.load()
  const valid = (device: StoredDevice) => now() - device.lastSeen < DEVICE_IDLE_MS && device.created > signedOutAt
  let devices: StoredDevice[] = (store.load() ?? []).filter(valid)
  
  let lastWrite = now()
  let listeners: http.Server[] = []
  let bound: { port: number; hosts: ReadonlySet<string>; addresses: ReadonlyArray<Address> } | undefined
  let pairing: { hash: Buffer; expires: number } | undefined
  type Pending = PairingRequest & {
    readonly expires: number
    readonly check: string
    status: "waiting" | "approved"
  }
  let pending: Pending[] = []
  let wrongChecks = 0
  const failures = new Map<string, { count: number; since: number }>()
  const connections = new Map<string, number>()
  let lastRefresh = now()
  // A store that failed a write cannot be trusted to read back either: from then on this session's own list is the
  // truth, so a phone is never signed out because the Keychain was unavailable.
  let storeBroken = false
  // Identity verdicts per peer address: a pass is trusted for 10 minutes, a refusal re-checked after 30 seconds (so a
  // transient tailscale error does not lock a device out, and a refused peer cannot make us spawn whois per packet).
  const peers = new Map<string, { verdict: Promise<boolean>; until: number }>()
  const sockets = new Map<string, Set<Socket>>()
  const changeListeners = new Set<() => void>()
  let keepAwake: ChildProcess | undefined

  const changed = () => {
    for (const listener of changeListeners) listener()
  }
  // Every write starts from what is stored now, so two LocalCode windows never undo each other's changes.
  const live = (list: StoredDevice[]) => {
    signedOutAt = Math.max(signedOutAt, signOuts.load())
    return list.filter(valid)
  }
  // Under a lock shared by every LocalCode window, so a sign-out cannot be undone by another window's write landing after
  // it. When the store cannot be read, the change applies to this window only and nothing is written.
  const write = (change: (stored: StoredDevice[]) => StoredDevice[]) => {
    withLock(() => {
      const stored = store.load()
      if (stored === undefined) {
        devices = live(change(devices))
        return
      }
      devices = live(change(stored))
      if (store.save(devices) === false) {
        storeBroken = true
        log("could not save paired devices; keeping them for this session only")
      }
    })
    lastWrite = now()
    lastRefresh = now()
  }
  // Another window may have signed devices out; adopt the stored list and cut those devices' connections.
  const refresh = () => {
    if (storeBroken || now() - lastRefresh < STORE_REFRESH_MS) return
    lastRefresh = now()
    const raw = store.load()
    if (raw === undefined) return
    const stored = live(raw)
    if (stored.length !== raw.length) write((list) => list)
    const keep = new Set(stored.map((device) => device.hash))
    for (const device of devices) if (!keep.has(device.hash)) cut(device.id)
    const seen = new Map(devices.map((device) => [device.hash, device.lastSeen]))
    devices = stored.map((device) => ({ ...device, lastSeen: Math.max(device.lastSeen, seen.get(device.hash) ?? 0) }))
  }
  const cut = (id: string) => {
    for (const socket of sockets.get(id) ?? []) socket.destroy()
    sockets.delete(id)
  }
  const livePending = () => {
    pending = pending.filter((item) => item.expires > now())
    return pending
  }
  const peerAddress = (socket: Socket) => (socket.remoteAddress ?? "").replace(/^::ffff:/, "")

  // Of the cookie values presented, exactly one may belong to a device paired from this peer, so a value tossed in from
  // another port on this host cannot sign anyone in. (A page on another port can still overwrite or flood the cookie
  // and sign the phone out until it pairs again; cookies are not isolated by port. That is a nuisance, not a way in.)
  let lastMiss = ""
  const findDevice = (tokens: ReadonlyArray<string>, peer: string) => {
    refresh()
    const matches = tokens
      .filter((token) => token.length > 0 && token.length <= 128)
      .map((token) => {
        const hash = sha256(token)
        return devices.find((item) => valid(item) && safeEqual(Buffer.from(item.hash, "hex"), hash))
      })
      .filter((device): device is StoredDevice => device !== undefined)
    if (matches.length !== 1) {
      lastMiss = tokens.length === 0 ? "no sign-in cookie" : matches.length === 0 ? "unknown sign-in" : "two sign-ins"
      return undefined
    }
    const device = matches[0]!
    if (device.peer !== peer) {
      lastMiss = "sign-in from another address"
      return undefined
    }
    if (now() - device.lastSeen >= DEVICE_IDLE_MS) {
      write((stored) => stored.filter((item) => item.hash !== device.hash))
      return undefined
    }
    const seen = { ...device, lastSeen: now() }
    devices = devices.map((item) => (item === device ? seen : item))
    if (now() - lastWrite > LAST_SEEN_WRITE_MS)
      write((stored) => stored.map((item) => (item.hash === device.hash ? { ...item, lastSeen: seen.lastSeen } : item)))
    return seen
  }

  const respond = (res: http.ServerResponse, status: number, body: string, headers: Record<string, string> = {}) => {
    // A request the browser already cancelled (a reload, a closed tab) is not an error worth recording.
    if (status >= 400 && !res.destroyed && !res.socket?.destroyed) {
      const req = res.req
      const why = status === 401 && lastMiss ? ` (${lastMiss})` : ""
      log(`${status} ${req?.method ?? "?"} ${(req?.url ?? "").slice(0, 120)} from ${req ? peerAddress(req.socket) : "?"}${why}`)
    }
    if (res.headersSent) return void res.destroy()
    res.writeHead(status, {
      ...SECURITY_HEADERS,
      "cache-control": "no-store",
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      ...headers,
    })
    res.end(body)
  }

  // Step 1: the one-time link. It never signs anyone in; it files a request the owner approves on the Mac.
  const redeem = (req: http.IncomingMessage, res: http.ServerResponse, code: string) => {
    const address = peerAddress(req.socket)
    const record = failures.get(address)
    if (record && now() - record.since > FAILURE_WINDOW_MS) failures.delete(address)
    if ((failures.get(address)?.count ?? 0) >= MAX_FAILURES_PER_ADDRESS)
      return respond(res, 429, page("Too many attempts", "Wait a few minutes, then scan a new code from /remote."))
    const current = pairing
    const valid = current !== undefined && now() < current.expires && safeEqual(sha256(code), current.hash)
    if (!valid) {
      const entry = failures.get(address) ?? { count: 0, since: now() }
      failures.set(address, { count: entry.count + 1, since: entry.since })
      return respond(
        res,
        403,
        page("This link has expired or was already used", "Type /remote in LocalCode on your Mac and scan the new code."),
      )
    }
    pairing = undefined
    const request: Pending = {
      id: randomBytes(16).toString("base64url"),
      name: deviceName(req.headers["user-agent"]),
      address,
      expires: now() + APPROVAL_TTL_MS,
      check: String(randomBytes(4).readUInt32BE(0) % 1_000_000).padStart(6, "0"),
      status: "waiting",
    }
    pending = [...livePending(), request]
    alert(`${request.name} asks to control LocalCode. Approve or deny it in LocalCode.`)
    changed()
    respond(res, 303, "", { location: `/auth/wait/${request.id}` })
  }

  // Step 2: the phone waits on a plain page that reloads itself (no script) until the owner decides.
  const wait = (req: http.IncomingMessage, res: http.ServerResponse, id: string) => {
    const request = livePending().find((item) => safeEqual(Buffer.from(item.id), Buffer.from(id)))
    // Bound to the address that redeemed the link, so a leaked wait URL is useless anywhere else.
    if (!request || request.address !== peerAddress(req.socket))
      return respond(res, 403, page("Not approved", "Type /remote in LocalCode on your Mac and scan the new code."))
    if (request.status === "waiting")
      return respond(
        res,
        200,
        page(
          "Type this code on your Mac",
          `LocalCode is asking whether this ${request.name} may control it. Type the six digits in LocalCode on your Mac to allow it. This page continues by itself.`,
          request.check,
        ),
        { refresh: "2" },
      )
    pending = pending.filter((item) => item !== request)
    const token = randomBytes(32).toString("base64url")
    const device: StoredDevice = {
      id: randomBytes(6).toString("hex"),
      name: request.name,
      // Always after the last sign-out, even within the same millisecond.
      created: Math.max(now(), signedOutAt + 1),
      lastSeen: now(),
      hash: sha256(token).toString("hex"),
      peer: request.address,
    }
    write((stored) => [...stored, device])
    changed()
    respond(res, 303, "", {
      location: "/?open=current",
      // No Clear-Site-Data here: iPhone WebKit applies it to the cookie set by this same response and signs the phone
      // straight out. The self-removing service worker below clears anything planted at this origin instead.
      "set-cookie": `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}`,
    })
  }

  // Layer 2, enforced per request before any routing (a paused socket is not enough: Bun keeps parsing it).
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const address = peerAddress(req.socket)
    req.pause()
    void verdict(address).then((ok) => {
      if (!ok) {
        log(`refused ${req.method} ${(req.url ?? "").slice(0, 120)} from ${address}: not this owner's Tailscale device`)
        req.socket.destroy()
        return
      }
      // route() pipes the body upstream, which resumes it; nothing is read before then.
      route(req, res)
    })
  }

  const route = (req: http.IncomingMessage, res: http.ServerResponse) => {
    if (!bound || !bound.hosts.has((req.headers.host ?? "").toLowerCase()))
      return respond(res, 421, page("Wrong address", "Open the link shown by /remote."))
    // Origin-form targets only: "//x", "http://x/" (absolute form), "*" and backslashes are refused, not parsed.
    const raw = req.url ?? ""
    if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\\"))
      return respond(res, 400, page("Bad request", ""))
    const query = raw.indexOf("?")
    const rawPath = query === -1 ? raw : raw.slice(0, query)
    const canonical = canonicalPath(rawPath)
    if (canonical === undefined) return respond(res, 400, page("Bad request", ""))
    const method = (req.method ?? "GET").toUpperCase()
    const readOnly = method === "GET" || method === "HEAD"

    const connect = rawPath.match(/^\/auth\/connect\/([A-Za-z0-9_-]{16,64})$/)
    if (connect && readOnly) return redeem(req, res, connect[1]!)
    const waiting = rawPath.match(/^\/auth\/wait\/([A-Za-z0-9_-]{16,64})$/)
    if (waiting && readOnly) return wait(req, res, waiting[1]!)

    // No service worker on the phone: whatever registers at this origin is replaced by one that removes itself and
    // every cache, so a worker planted while sharing was off cannot serve the next session.
    if (canonical === "/sw.js" || canonical === "/registersw.js") {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "text/javascript; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      })
      return void res.end(
        canonical === "/sw.js"
          ? "self.addEventListener('install',()=>self.skipWaiting());self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(k=>Promise.all(k.map(n=>caches.delete(n)))).then(()=>self.registration.unregister())))"
          : "",
      )
    }

    // The app's icons and manifest are public build files: iOS fetches the Home Screen icon without cookies.
    const publicAsset =
      readOnly &&
      /^\/(favicon\.ico|site\.webmanifest|icons\/[a-z0-9_-]+\/[a-z0-9_.-]+\.(png|ico|svg))$/.test(canonical)

    lastMiss = ""
    const device = findDevice(cookies(req.headers.cookie, COOKIE), peerAddress(req.socket))
    if (!device && !publicAsset)
      return respond(
        res,
        401,
        page("Not paired", "Type /remote in LocalCode on your Mac, then scan the code with your iPhone camera."),
      )
    // Fetch Metadata first (other ports on this host are same-site, so SameSite alone would let them through), then
    // Origin for anything that changes state.
    const site = req.headers["sec-fetch-site"]
    if (site !== undefined && site !== "same-origin" && site !== "none")
      return respond(res, 403, page("Blocked", "Cross-site request."))
    if (!readOnly && req.headers.origin !== `http://${req.headers.host}`)
      return respond(res, 403, page("Blocked", "Cross-site request."))
    if (blockedRoute(canonical, method))
      return respond(res, 403, page("Not available from a phone", "Do this in LocalCode on your Mac."))
    // The chat open on the Mac right now: the phone opens it after pairing and from its Home Screen icon.
    if (canonical === "/localcode/current" && readOnly) {
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      })
      return void res.end(JSON.stringify({ sessionID: currentSession ?? null }))
    }
    if (canonical === "/localcode/settings" && input.settings && (readOnly || method === "POST")) {
      if (device) track(device.id, req.socket)
      return settingsRoute(req, res, input.settings, readOnly)
    }
    // Live view: one JPEG of the Mac's screen, read-only, behind Settings > Experimental features.
    if (canonical === "/localcode/live/frame" && readOnly) {
      req.resume()
      if (device) track(device.id, req.socket)
      return liveRoute(res)
    }
    if (canonical === "/localcode" || canonical.startsWith("/localcode/")) {
      const path = controlRoute(canonical, method, query === -1 ? "" : raw.slice(query + 1))
      if (!path || !input.control) {
        req.resume()
        return respond(res, 404, page("Not available from a phone", ""), { connection: "close" })
      }
      if (device) track(device.id, req.socket)
      return controlForward(req, res, input.control, method, path)
    }

    const headers: http.OutgoingHttpHeaders = { ...req.headers }
    for (const name of String(req.headers.connection ?? "").split(",")) delete headers[name.trim().toLowerCase()]
    for (const name of DROPPED_REQUEST_HEADERS) delete headers[name]
    headers.host = upstream.host
    if (headers.origin) headers.origin = upstream.origin
    if (input.authorization) headers.authorization = input.authorization
    const forward = http.request(
      { host: upstream.hostname, port: upstream.port, method, path: raw, headers },
      (reply) => {
        const out: http.OutgoingHttpHeaders = { ...reply.headers, ...SECURITY_HEADERS }
        for (const name of DROPPED_RESPONSE_HEADERS) delete out[name]
        out["content-security-policy"] = lockPolicy(reply.headers["content-security-policy"] as string | undefined)
        if ((reply.statusCode ?? 502) >= 400)
          log(`upstream ${reply.statusCode} ${method} ${raw.slice(0, 120)} from ${peerAddress(req.socket)}`)
        res.writeHead(reply.statusCode ?? 502, out)
        reply.pipe(res)
      },
    )
    if (device) track(device.id, req.socket)
    forward.on("error", () => respond(res, 502, page("LocalCode is not responding", "")))
    res.on("close", () => forward.destroy())
    req.pipe(forward)
  }

  const liveRoute = (res: http.ServerResponse) => {
    const fail = (status: number, error: string) => {
      if (res.headersSent || res.destroyed) return
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      })
      res.end(JSON.stringify({ error }))
    }
    const experimental = input.settings ? input.settings.get().then((value) => value.experimental === true) : undefined
    void Promise.resolve(experimental ?? false)
      .catch(() => false)
      .then(async (on) => {
        if (!on) return fail(403, LiveView.OFF)
        const frame = await liveFrame()
        if ("error" in frame) return fail(503, frame.error)
        if (res.headersSent || res.destroyed) return
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          "content-type": "image/jpeg",
          "content-length": String(frame.jpeg.byteLength),
          "cache-control": "no-store",
          "content-security-policy": "default-src 'none'",
        })
        res.end(frame.jpeg)
      })
      .catch(() => fail(503, LiveView.FAILED))
  }

  const settingsRoute = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    settings: NonNullable<typeof input.settings>,
    readOnly: boolean,
  ) => {
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        "content-security-policy": "default-src 'none'",
      })
      res.end(JSON.stringify(body))
    }
    if (readOnly) {
      req.resume()
      return void settings.get().then((value) => reply(200, value), () => reply(500, { error: "Could not read settings" }))
    }
    const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase()
    if (type !== "application/json") {
      req.resume()
      return respond(res, 415, page("Bad request", ""), { connection: "close" })
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > CONTROL_BODY_LIMIT) {
        respond(res, 413, page("Bad request", ""), { connection: "close" })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (size > CONTROL_BODY_LIMIT) return
      let change: Partial<PhoneSettings> | undefined
      try {
        change = settingsChange(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"))
      } catch {
        change = undefined
      }
      if (!change) return reply(400, { error: "Unsupported setting" })
      log(`settings ${Object.entries(change).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(" ")} from ${peerAddress(req.socket)}`)
      void settings.set(change).then((value) => reply(200, value), () => reply(500, { error: "Could not save settings" }))
    })
    req.resume()
  }

  // A fresh request to the supervisor: nothing from the phone's headers is copied, the body must be small JSON, and the
  // token is added here.
  const controlForward = (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    control: { readonly url: string; readonly token: string },
    method: string,
    path: string,
  ) => {
    const target = new URL(control.url)
    const send = (body?: Buffer) => {
      const forward = http.request(
        {
          host: target.hostname,
          port: target.port,
          method,
          path,
          headers: {
            host: target.host,
            "x-localcode-token": control.token,
            ...(body ? { "content-type": "application/json", "content-length": String(body.length) } : {}),
          },
          timeout: 30_000,
        },
        (reply) => {
          const status = reply.statusCode ?? 502
          if (method === "POST" || status >= 400) log(`localcode ${status} ${method} ${path} from ${peerAddress(req.socket)}`)
          res.writeHead(status, {
            ...SECURITY_HEADERS,
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": "default-src 'none'",
          })
          reply.pipe(res)
        },
      )
      forward.on("timeout", () => forward.destroy(new Error("timeout")))
      forward.on("error", () => respond(res, 502, page("LocalCode is not responding", "")))
      res.on("close", () => forward.destroy())
      forward.end(body)
    }
    if (method !== "POST") return send()
    const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase()
    if (type !== "application/json") {
      req.resume()
      return respond(res, 415, page("Bad request", ""), { connection: "close" })
    }
    const chunks: Buffer[] = []
    let size = 0
    req.on("data", (chunk: Buffer) => {
      size += chunk.length
      if (size > CONTROL_BODY_LIMIT) {
        respond(res, 413, page("Bad request", ""), { connection: "close" })
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on("end", () => {
      if (size > CONTROL_BODY_LIMIT) return
      const body = Buffer.concat(chunks)
      try {
        const parsed = JSON.parse(body.length ? body.toString("utf8") : "{}")
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not an object")
      } catch {
        return respond(res, 400, page("Bad request", ""))
      }
      send(body.length ? body : Buffer.from("{}"))
    })
    // handle() paused the request until the identity check passed; a data listener alone does not resume it.
    req.resume()
  }

  const track = (id: string, socket: Socket) => {
    const set = sockets.get(id) ?? new Set()
    if (set.has(socket)) return
    set.add(socket)
    sockets.set(id, set)
    socket.once("close", () => set.delete(socket))
  }

  // Identity verdicts per peer address: a pass is trusted for 10 minutes, a refusal re-checked after 30 seconds (so a
  // transient tailscale error does not lock a device out, and a refused peer cannot make us spawn whois per request).
  const verdict = (address: string) => {
    if (isLocal(address)) return Promise.resolve(false)
    let entry = peers.get(address)
    if (!entry || entry.until <= now()) {
      const check = verifyPeer(address).catch(() => false)
      const fresh = { verdict: check, until: now() + 30_000 }
      peers.set(address, fresh)
      void check.then((ok) => {
        if (ok) fresh.until = now() + 10 * 60_000
      })
      entry = fresh
    }
    return entry.verdict
  }

  // Early drop for refused peers and a per-peer connection cap; the per-request check in handle is the real gate.
  const admit = (socket: Socket) => {
    const address = peerAddress(socket)
    const open = (connections.get(address) ?? 0) + 1
    if (open > MAX_CONNECTIONS_PER_PEER) {
      log(`dropped a connection from ${address}: over ${MAX_CONNECTIONS_PER_PEER} open`)
      return void socket.destroy()
    }
    connections.set(address, open)
    socket.once("close", () => {
      const left = (connections.get(address) ?? 1) - 1
      if (left <= 0) connections.delete(address)
      else connections.set(address, left)
    })
    void verdict(address).then((ok) => {
      if (!ok) socket.destroy()
    })
  }

  const listenOn = (host: string, port: number) =>
    new Promise<http.Server>((resolve, reject) => {
      const server = http.createServer({ maxHeaderSize: 16 * 1024 }, handle)
      server.maxConnections = MAX_CONNECTIONS
      server.headersTimeout = 15_000
      server.requestTimeout = 0 // the event stream is long-lived
      server.on("connection", admit)
      server.on("upgrade", (_req, socket) => socket.destroy())
      server.on("connect", (_req, socket) => socket.destroy())
      server.on("clientError", (_error, socket) => socket.destroy())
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

  const bind = async (chosen: ReadonlyArray<Address>) => {
    await closeListeners()
    const tryPort = async (port: number) => {
      const opened: http.Server[] = []
      try {
        for (const address of chosen) {
          const server = await listenOn(address.host, port)
          opened.push(server)
          port = (server.address() as AddressInfo).port
        }
        return { opened, port }
      } catch (error) {
        for (const server of opened) server.close()
        throw error
      }
    }
    const result = await tryPort(PREFERRED_PORT).catch(() => tryPort(0))
    listeners = result.opened
    const hosts = new Set(chosen.map((address) => `${address.host}:${result.port}`.toLowerCase()))
    bound = { port: result.port, addresses: chosen, hosts }
    // This Mac's own Tailscale names (macbook.tailnet.ts.net and its short form) resolve only inside the owner's
    // tailnet, to these same addresses, so a bookmark can use a name that survives address changes.
    void Tailscale.rawStatus(false)
      .then((status: any) => {
        const full = String(status?.Self?.DNSName ?? "").replace(/\.$/, "").toLowerCase()
        if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(full)) return
        hosts.add(`${full}:${result.port}`)
        hosts.add(`${full.split(".")[0]}:${result.port}`)
      })
      .catch(() => {})
  }

  const state = (problem?: State["problem"]): State => ({
    port: bound?.port ?? 0,
    addresses: bound?.addresses ?? [],
    devices: devices.map(({ id, name, created, lastSeen }) => ({ id, name, created, lastSeen })),
    requests: livePending()
      .filter((item) => item.status === "waiting")
      .map(({ id, name, address }) => ({ id, name, address })),
    ...(problem ? { problem } : {}),
  })

  const stop = async () => {
    pairing = undefined
    pending = []
    wrongChecks = 0
    failures.clear()
    peers.clear()
    bound = undefined
    keepAwake?.kill()
    keepAwake = undefined
    await closeListeners()
    for (const set of sockets.values()) for (const socket of set) socket.destroy()
    sockets.clear()
    changed()
  }

  return {
    state: () => (bound ? state() : undefined),
    /** The chat open on the Mac, so the phone lands in it; undefined on the home screen. */
    setCurrentSession: (sessionID: string | undefined) => {
      currentSession = sessionID && /^[A-Za-z0-9_-]{1,128}$/.test(sessionID) ? sessionID : undefined
    },
    /** Called whenever a device asks to pair or the device list changes. */
    onChange: (listener: () => void) => {
      changeListeners.add(listener)
      return () => void changeListeners.delete(listener)
    },
    start: async (): Promise<State> => {
      const found = discover()
      if (found.length === 0) {
        await stop()
        return state("no-tailscale")
      }
      if (!tailscaleAvailable()) {
        await stop()
        return state("no-tailscale-cli")
      }
      // A Wi-Fi or Ethernet network handing out 100.64/10 addresses (carrier-grade NAT) overlaps Tailscale's range;
      // macOS would accept packets for the Tailscale address arriving from that network, so a device there could
      // pose as a Tailscale peer at the network layer. Refuse rather than rely on the remaining checks alone.
      if ((input.overlap ?? networkOverlap)()) {
        await stop()
        return state("network-overlap")
      }
      const same =
        bound !== undefined &&
        listeners.length > 0 &&
        found.length === bound.addresses.length &&
        found.every((address) => bound!.hosts.has(`${address.host}:${bound!.port}`.toLowerCase()))
      if (!same) await bind(found)
      // Keep the Mac from idle-sleeping while a phone may be driving it; ends with sharing or this process.
      if (!keepAwake && process.platform === "darwin")
        // -d too: computer use cannot capture a sleeping display ("cannot capture the screen"), and a Mac that
        // serves a phone is one nobody is sitting at, so its display would otherwise turn off within minutes.
        keepAwake = spawn("/usr/bin/caffeinate", ["-d", "-i", "-w", String(process.pid)], { stdio: "ignore" })
      return state()
    },
    pair: () => {
      const code = randomBytes(16).toString("base64url")
      pairing = { hash: sha256(code), expires: now() + PAIRING_TTL_MS }
      return { code, expiresIn: PAIRING_TTL_MS / 1000 }
    },
    /** Approves the waiting request whose phone shows these six digits. Three wrong tries deny every request. */
    approve: (digits: string): ApproveResult => {
      const typed = Buffer.from(digits.replace(/\D/g, ""))
      const request = livePending().find(
        (item) => item.status === "waiting" && safeEqual(Buffer.from(item.check), typed),
      )
      if (request) {
        request.status = "approved"
        wrongChecks = 0
        changed()
        return "approved"
      }
      wrongChecks++
      if (wrongChecks >= MAX_WRONG_CHECKS) {
        pending = []
        wrongChecks = 0
        changed()
        return "denied"
      }
      return "wrong"
    },
    /** Ends the pairing code as soon as /remote closes, so a code on a screen that is gone stops working. */
    cancelPairing: () => {
      pairing = undefined
    },
    deny: (id: string) => {
      pending = pending.filter((item) => item.id !== id)
      changed()
    },
    /** Signs every device out. False when the sign-out could not be saved, so other windows may still accept them. */
    revoke: () => {
      // Strictly after every device paired so far, even when two happen in the same millisecond.
      signedOutAt = Math.max(now(), ...devices.map((device) => device.created))
      const kept = signOuts.save(signedOutAt)
      write(() => [])
      for (const id of [...sockets.keys()]) cut(id)
      if (!kept) log("could not save the sign-out time; other LocalCode windows may still accept signed-out devices")
      changed()
      return kept
    },
    stop,
  }
}

export type Host = ReturnType<typeof make>

export function basicAuthorization(auth: { readonly username: string; readonly password: string } | undefined) {
  return auth ? `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}` : undefined
}

/** This Mac's Tailscale IPv4 addresses (100.64.0.0/10). */
export function addresses(): ReadonlyArray<Address> {
  const found: Address[] = []
  // On macOS Tailscale is a utun interface; a Wi-Fi network using carrier-grade NAT also hands out 100.64/10
  // addresses, and that must never count as Tailscale.
  for (const [name, entries] of Object.entries(os.networkInterfaces())) {
    if (process.platform === "darwin" && !name.startsWith("utun")) continue
    for (const entry of entries ?? [])
      if (!entry.internal && entry.family === "IPv4" && isTailscale(entry.address))
        found.push({ kind: "tailscale", host: entry.address })
  }
  return found.filter((item, index) => found.findIndex((other) => other.host === item.host) === index)
}

/** True when a network other than Tailscale gives this Mac an address in Tailscale's 100.64/10 range. */
export function networkOverlap() {
  if (process.platform !== "darwin") return false
  return Object.entries(os.networkInterfaces()).some(
    ([name, entries]) =>
      !name.startsWith("utun") &&
      (entries ?? []).some((entry) => !entry.internal && entry.family === "IPv4" && isTailscale(entry.address)),
  )
}

export function isTailscale(address: string) {
  const parts = address.split(".").map(Number)
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127
}

/** True only when the peer at this Tailscale address is signed in as the same Tailscale user as this Mac. */
export async function sameTailscaleUser(address: string) {
  if (!isTailscale(address)) return false
  const [status, peer] = await Promise.all([Tailscale.rawStatus(false), Tailscale.whois(address)])
  return sameUser(status, peer)
}

// A shared-in node keeps its sharer's identity, so it never matches; a tagged node has no user, so it never matches.
export function sameUser(status: any, whois: any) {
  const self = status?.Self?.UserID
  const owner = whois?.Node?.Tags?.length ? undefined : (whois?.UserProfile?.ID ?? whois?.Node?.User)
  return self !== undefined && self !== 0 && owner !== undefined && String(owner) === String(self)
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
          : "browser"
  const browser = /CriOS|Chrome/.test(ua) ? "Chrome" : /FxiOS|Firefox/.test(ua) ? "Firefox" : /Safari/.test(ua) ? "Safari" : ""
  return browser ? `${device} (${browser})` : device
}

// The path as the server's router will see it, or undefined when it could be read two ways. The router cuts the
// target at "?", ";" or "#" and decodes once; a raw "#" or ";", or an encoded "/", "\\", "." or "%" (double
// encoding), could make the router see a different path than this check, so all of them are refused outright.
// What is left is decoded once, slashes collapsed, dot segments resolved, case-folded, without a trailing slash.
export function canonicalPath(path: string): string | undefined {
  if (/[#;\\]/.test(path)) return undefined
  if (/%(2f|5c|2e|25|3b|23|3f|0[0-9a-f]|1[0-9a-f]|7f)/i.test(path)) return undefined
  let decoded: string
  try {
    decoded = decodeURIComponent(path)
  } catch {
    return undefined
  }
  if (/[\u0000-\u001f\u007f]/.test(decoded)) return undefined
  const out: string[] = []
  for (const segment of decoded.split("/")) {
    if (segment === "" || segment === ".") continue
    if (segment === "..") out.pop()
    else out.push(segment.toLowerCase())
  }
  return "/" + out.join("/")
}

export function cookies(header: string | undefined, name: string) {
  const values: string[] = []
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=")
    if (index > 0 && part.slice(0, index).trim() === name) values.push(part.slice(index + 1).trim())
  }
  return values.slice(0, 8)
}

// Every address this Mac answers on. A connection from one of them is a local process, not a phone.
export function localAddresses() {
  const found = new Set<string>(["127.0.0.1", "::1"])
  for (const entries of Object.values(os.networkInterfaces()))
    for (const entry of entries ?? []) found.add(entry.address.replace(/^::ffff:/, ""))
  return found
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest()
}

function safeEqual(a: Buffer, b: Buffer) {
  return a.length === b.length && timingSafeEqual(a, b)
}

// The pages the proxy itself serves (pairing, refusals): LocalCode's mark and colours, light or dark with the system,
// no script, safe-area aware. `check` shows the six approval digits large enough to read across a desk.
function page(title: string, body: string, check?: string) {
  const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const mark = `<svg viewBox="2 2 28 28" width="44" height="44" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter"><path d="M4 27V13L16 5L28 13V27Z"/><path d="M11 17.5L13.5 20L11 22.5"/></g><rect x="17" y="17.5" width="5" height="5" fill="#5f87ff"/></svg>`
  const digits = check ? `<p class="check" id="check" aria-label="${escape(check.split("").join(" "))}">${escape(check.slice(0, 3))} ${escape(check.slice(3))}</p>` : ""
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark"><meta name="theme-color" media="(prefers-color-scheme: dark)" content="#0f1113"><meta name="theme-color" media="(prefers-color-scheme: light)" content="#f5f7f8"><title>LocalCode</title><style>
:root{--bg:#f5f7f8;--surface:#ffffff;--text:#0b0e11;--muted:#5a6672;--line:#cdd3da;--accent:#2457e6}
@media (prefers-color-scheme:dark){:root{--bg:#0f1113;--surface:#171c21;--text:#f2f4f5;--muted:#8c98a3;--line:#232a2d;--accent:#5f87ff}}
*{box-sizing:border-box}html{-webkit-text-size-adjust:100%}
body{margin:0;min-height:100dvh;background:var(--bg);color:var(--text);font:17px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text",system-ui,sans-serif;display:flex;flex-direction:column;justify-content:center;padding:max(32px,env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) max(32px,env(safe-area-inset-bottom)) max(24px,env(safe-area-inset-left))}
main{max-width:420px;width:100%;margin:0 auto}
.brand{display:flex;align-items:center;gap:12px;color:var(--text);margin-bottom:28px;font:600 20px/1 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:-.01em}
.tag{font:500 12px/1 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;letter-spacing:.02em;color:var(--muted);border:1px solid var(--line);border-radius:999px;padding:4px 8px}
h1{font-size:24px;line-height:1.25;font-weight:650;letter-spacing:-.015em;margin:0 0 12px}
p{margin:0;color:var(--muted)}
.check{margin:24px 0;padding:22px 0;border:1px solid var(--line);border-radius:14px;background:var(--surface);color:var(--accent);text-align:center;font:600 44px/1 ui-monospace,"SF Mono",Menlo,monospace;letter-spacing:.08em;font-variant-numeric:tabular-nums}
</style></head><body><main><div class="brand">${mark}<span>localcode</span><span class="tag">experimental</span></div><h1>${escape(title)}</h1>${digits}<p>${escape(body)}</p></main></body></html>`
}

// A notification on the Mac for every pairing request, so one the owner did not start is visible. The message is an
// argument to the script, never part of its source.
function notify(message: string) {
  if (process.platform !== "darwin") return
  execFile(
    "/usr/bin/osascript",
    [
      "-e",
      "on run argv",
      "-e",
      'display notification (item 1 of argv) with title "LocalCode remote control"',
      "-e",
      "end run",
      message,
    ],
    { timeout: 5000 },
    () => {},
  )
}

// What the proxy refused, and why: an audit trail for the owner and for debugging a phone that cannot load something.
// Never contains tokens or codes beyond the path (pairing paths are cut before the code).
function signOutFile() {
  const file = path.join(
    process.env.LOCALCODE_AGENT_RUN_DIR || path.join(os.homedir(), ".local", "share", "localcode-agent", "run"),
    "remote-signed-out",
  )
  return {
    load: () => {
      try {
        const value = Number(readFileSync(file, "utf8").trim())
        return Number.isFinite(value) ? value : 0
      } catch {
        return 0
      }
    },
    save: (at: number) => {
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(file + ".tmp", String(at), { mode: 0o600 })
        renameSync(file + ".tmp", file)
        return true
      } catch {
        return false
      }
    },
  }
}

function auditLog(line: string) {
  try {
    const dir = process.env.LOCALCODE_AGENT_RUN_DIR || path.join(os.homedir(), ".local", "share", "localcode-agent", "run")
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const safe = line.replace(/(\/auth\/(connect|wait)\/)[A-Za-z0-9_-]+/g, "$1…")
    appendFileSync(path.join(dir, "remote-access.log"), `${new Date().toISOString()} ${safe}\n`, { mode: 0o600 })
  } catch {}
}

// A lock directory shared by every LocalCode process of this user; a lock older than 10 s is from a crashed process.
function fileLock<T>(fn: () => T): T {
  const dir = path.join(os.homedir(), ".local", "share", "localcode-agent", "remote-devices.lock")
  mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 3000
  while (true) {
    try {
      mkdirSync(dir, { mode: 0o700 })
      break
    } catch {
      try {
        if (Date.now() - statSync(dir).mtimeMs > 10_000) rmSync(dir, { recursive: true, force: true })
      } catch {}
      if (Date.now() > deadline) break // never wedge the UI; worst case is the race the lock narrows
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try {
    return fn()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

// Paired devices: only token hashes. macOS keeps them in the login Keychain; elsewhere a 0600 file.
function deviceStore(): DeviceStore {
  const file = path.join(os.homedir(), ".local", "share", "localcode-agent", "remote-devices.json")
  const parse = (text: string): StoredDevice[] => {
    try {
      const value = JSON.parse(text)
      if (!Array.isArray(value)) return []
      return value
        .filter(
          (item) =>
            typeof item?.hash === "string" &&
            /^[0-9a-f]{64}$/.test(item.hash) &&
            typeof item.id === "string" &&
            typeof item.name === "string" &&
            Number.isFinite(item.created) &&
            Number.isFinite(item.lastSeen) &&
            typeof item.peer === "string" &&
            /^\d{1,3}(\.\d{1,3}){3}$/.test(item.peer),
        )
        .map((item) => ({
          id: String(item.id).slice(0, 32),
          name: String(item.name).slice(0, 64),
          created: item.created,
          lastSeen: item.lastSeen,
          hash: item.hash,
          peer: item.peer,
        }))
    } catch {
      return []
    }
  }
  const fileStore: DeviceStore = {
    load: () => {
      try {
        return parse(readFileSync(file, "utf8"))
      } catch (error: any) {
        return error?.code === "ENOENT" ? [] : undefined
      }
    },
    save: (list) => {
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(file, JSON.stringify(list), { mode: 0o600 })
        chmodSync(file, 0o600)
        return true
      } catch {
        return false
      }
    },
  }
  if (process.platform === "darwin") {
    // The login Keychain by path, not through the search list: the list can be empty (a different HOME, a fresh
    // account), and a lookup there answers "not found", which must never read as "no paired devices".
    const keychain = path.join(os.homedir(), "Library", "Keychains", "login.keychain-db")
    const keychainStore: DeviceStore = {
      // Read fresh each time: writes merge with what other LocalCode windows stored.
      load: () => {
        if (!existsSync(keychain)) return undefined
        try {
          return parse(
            execFileSync(
              "/usr/bin/security",
              ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", keychain],
              { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] },
            ),
          )
        } catch (error: any) {
          // 44: no such item yet (nothing paired). Anything else (locked keychain, timeout) is "unknown".
          return error?.status === 44 ? [] : undefined
        }
      },
      // Synchronous so writes land in order. Only hashes and labels pass through argv; none of it signs anyone in.
      save: (list) => {
        if (!existsSync(keychain)) return false
        try {
          if (list.length === 0) {
            try {
              execFileSync(
                "/usr/bin/security",
                ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, keychain],
                { stdio: "ignore", timeout: 5000 },
              )
            } catch (error: any) {
              if (error?.status !== 44) return false
            }
            return true
          }
          execFileSync(
            "/usr/bin/security",
            ["add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", JSON.stringify(list), keychain],
            { stdio: "ignore", timeout: 5000 },
          )
          return true
        } catch {
          return false
        }
      },
    }
    // A Mac serving with nobody logged in (LocalCode started at boot) has a locked login Keychain. Paired devices then
    // live in a 0600 file in the owner's 0700 data folder as well, so a phone stays paired across restarts. Both hold
    // only token hashes; the lists are merged on read.
    return {
      load: () => {
        const fromKeychain = keychainStore.load()
        const fromFile = fileStore.load()
        if (fromKeychain === undefined && fromFile === undefined) return undefined
        const merged = new Map<string, StoredDevice>()
        for (const device of [...(fromFile ?? []), ...(fromKeychain ?? [])]) {
          const seen = merged.get(device.id)
          if (!seen || device.lastSeen > seen.lastSeen) merged.set(device.id, device)
        }
        return [...merged.values()]
      },
      save: (list) => {
        const inFile = fileStore.save(list)
        const inKeychain = keychainStore.save(list)
        return inFile || inKeychain
      },
    }
  }
  return fileStore
}
