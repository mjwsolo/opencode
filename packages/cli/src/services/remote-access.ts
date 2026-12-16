export * as RemoteAccess from "./remote-access"

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { appendFile, chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises"
import http from "node:http"
import type { AddressInfo, Socket } from "node:net"
import os from "node:os"
import path from "node:path"
import { LiveView } from "./live-view"
import { Tailscale } from "./tailscale"

// LocalCode's phone access ("/remote" and `localcode host`). Security model, layer by layer:
//
// 1. Network: Tailscale only. The proxy listens on this Mac's Tailscale address and nowhere else, and only while sharing
//    is on (/remote, or `localcode host`). WireGuard gives end-to-end encryption, pinned device keys and forward secrecy
//    with no relay of ours. (A plain-HTTP Wi-Fi mode was dropped: an attacker on the Wi-Fi could rewrite the web app in
//    transit, which no cookie or header can prevent.) Sharing refuses to start while another network on this Mac hands
//    out addresses in Tailscale's range, since a device there could pose as a Tailscale peer.
// 2. Identity is the Tailscale account. For every request, before any routing, `tailscale whois` names the peer's node
//    and its user. A node of the same Tailscale user as this Mac is the owner and is let in, with no pairing code and no
//    sign-in. Everything else is refused: other users of a shared tailnet, tagged nodes (no user) and nodes shared in
//    from another tailnet (a sharer, or another tailnet's user) get a page saying this LocalCode belongs to another
//    account. If whois fails, errors or answers something unexpected, the request is refused (never let in), and
//    connections from this Mac's own addresses are dropped (a local process would otherwise pass as the owner).
//    So anyone who can sign in to the owner's Tailscale account on a device can use LocalCode on this Mac, and so can
//    any program on such a device that can reach the tailnet (a browser, another app). That is the same trust Tailscale
//    SSH places in the account: protect the Tailscale account (its identity provider, two-factor sign-in, device
//    approval in the tailnet's settings) as you would SSH keys.
// 3. Sign-in cookie, as bookkeeping: an owner device's first request gets a per-browser 256-bit token in an HttpOnly,
//    SameSite=Strict cookie, re-issued whenever it is missing (a cleared cookie, iOS Chrome after a network change). It
//    names the device in the Mac's list and ties its open connections to it; it is never what lets a device in. Only its
//    SHA-256 is stored (macOS Keychain and a 0600 file), with the Tailscale node it belongs to, merged under a lock on
//    every write and re-read every 10 s, so a change in one LocalCode window reaches the others. Unused entries expire
//    after 30 days.
// 4. Signing out: the owner can sign out one device (or every device) on the Mac. That records the device's Tailscale
//    node (its stable ID) as signed out, drops its sign-ins and open connections, and refuses that node with "This
//    device was signed out on your Mac" until the owner allows it again on the Mac (/remote, or `localcode remote`
//    through the host's control socket). An unreadable signed-out list refuses every device it could not check.
// 5. The private server keeps its own password, which never leaves this process: the proxy adds it upstream.
// 6. Requests: Host allow-list (DNS rebinding), origin-form paths only, checks on the decoded case-folded path, Fetch
//    Metadata and Origin (CSRF: identity comes from the network, so a page on another site open on the owner's phone
//    must not be able to drive LocalCode through it; checked before any cookie is issued), hop-by-hop and forwarding
//    headers dropped, websocket upgrades, CONNECT and absolute-form targets refused. The server's own pairing, debug
//    dumps, credentials, plugin installs and free-form MCP/config/integration writes are closed to phones.
// What an owner device can do: everything the owner can do in LocalCode, by design, including running commands and
// writing files through the agent and the terminal. Signing it out ends its access; it does not undo what was done.
// That is why /remote is an experimental feature, off until the owner switches it on.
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

/** A Tailscale node the owner signed out; refused until the owner allows it again on the Mac. */
export type SignedOutNode = {
  /** Tailscale's stable node ID. */
  readonly node: string
  readonly name: string
  readonly at: number
}

/** Who a Tailscale peer is, from `tailscale whois`. */
export type Identity =
  /** A node of the same Tailscale user as this Mac: the owner. `node` is its stable ID, `name` its host name and OS. */
  | { readonly kind: "owner"; readonly node: string; readonly name: string }
  /** Another Tailscale user, a tagged node or a node shared in from another tailnet. */
  | { readonly kind: "other" }
  /** Tailscale could not say (whois failed or answered something unexpected). Refused, never let in. */
  | { readonly kind: "unknown" }

export type State = {
  readonly port: number
  readonly addresses: ReadonlyArray<Address>
  /** Devices signed in, one per Tailscale node (a node's browsers are one device). */
  readonly devices: ReadonlyArray<Device>
  /** Devices the owner signed out, refused until allowed again. */
  readonly signedOut: ReadonlyArray<SignedOutNode>
  /** Why sharing cannot start, when it cannot. */
  readonly problem?: "no-tailscale" | "no-tailscale-cli" | "network-overlap"
}

export type StoredDevice = Device & {
  readonly hash: string
  /** The Tailscale address the browser signed in from; its cookie is only honoured from there. */
  readonly peer: string
  /** The Tailscale node (stable ID) it belongs to. Absent on entries paired before identity came from Tailscale. */
  readonly node?: string
}

export type DeviceStore = {
  /** undefined when the store could not be read (locked keychain, timeout): never treated as "no devices". */
  readonly load: () => StoredDevice[] | undefined
  /** false when the write did not land; the store is then not trusted for reads either. */
  readonly save: (list: ReadonlyArray<StoredDevice>) => boolean | void
  /**
   * The same, without blocking the event loop (the Keychain is a `security` process per call). With both, the
   * periodic re-read and the writes made while serving requests (a sign-in, the hourly last-seen time) run in the
   * background, so the TUI and every phone stream it proxies never stall on them.
   */
  readonly loadAsync?: () => Promise<StoredDevice[] | undefined>
  readonly saveAsync?: (list: ReadonlyArray<StoredDevice>) => Promise<boolean>
}

export type SignedOutStore = {
  /** undefined when the list could not be read: every device it would have to check is refused. */
  readonly load: () => SignedOutNode[] | undefined
  readonly save: (list: ReadonlyArray<SignedOutNode>) => boolean
}

const PREFERRED_PORT = 4097
const DEVICE_IDLE_MS = 30 * 24 * 60 * 60 * 1000
const LAST_SEEN_WRITE_MS = 60 * 60 * 1000
// Sign-ins kept per Tailscale node: each browser (Safari, a Home Screen app, Chrome) has its own cookie, and a lost
// cookie leaves an orphan until this cap or the 30-day expiry drops it.
const MAX_SIGNINS_PER_NODE = 8
// A cookie issued to a node and browser is handed out again for this long, so a page's first burst of parallel
// requests shares one sign-in instead of minting one each.
const REISSUE_MS = 60 * 1000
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

// Endpoints a phone never reaches, on the canonical path: the server's own pairing, debug dumps, credentials, plugin
// installs, adding MCP servers or integrations with free-form commands, and config writes. They keep the phone to what
// LocalCode's own screens offer; they are not a sandbox (an owner device can run commands through the agent, as the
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

/**
 * "Continue on phone": the web app's address for one chat on this server. The app names a server by its origin (the
 * address the phone used, `location.origin`) in base64url, so the link opens that chat and not the home screen.
 */
export function sessionPath(origin: string, sessionID: string) {
  return `/server/${Buffer.from(origin).toString("base64url")}/session/${sessionID}`
}

/** The session a `/localcode/open/<sessionID>` link names, or undefined for any other path. Matched on the raw path:
 * session IDs are case-sensitive and the canonical path is folded. */
export function openTarget(rawPath: string) {
  return /^\/localcode\/open\/([A-Za-z0-9_-]{1,128})$/.exec(rawPath)?.[1]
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
  /** Tests only: the devices the owner signed out, by Tailscale node. */
  readonly signedOutNodes?: SignedOutStore
  /** Tests only: whether another network on this Mac uses Tailscale's address range. */
  readonly overlap?: () => boolean
  /** Tests only: where the last "sign out every device" time is kept, apart from the device list. */
  readonly signOuts?: { readonly load: () => number; readonly save: (at: number) => boolean }
  readonly discover?: () => ReadonlyArray<Address>
  /** Who a peer is; defaults to asking Tailscale (`tailscale whois`). */
  readonly identify?: (address: string) => Promise<Identity>
  readonly tailscaleAvailable?: () => boolean
  readonly notify?: (message: string) => void
  readonly now?: () => number
  readonly isLocal?: (address: string) => boolean
  readonly lock?: <T>(fn: () => T) => T
  /** Tests only: the same lock, taken without blocking. */
  readonly lockAsync?: <T>(fn: () => Promise<T>) => Promise<T>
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
  const withLockAsync = input.lockAsync ?? fileLockAsync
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
  const identify = input.identify ?? tailscaleIdentity
  const tailscaleAvailable = input.tailscaleAvailable ?? Tailscale.available
  const alert = input.notify ?? notify
  // "Sign out every device" is also kept as a time in its own file, so a device list that could not be rewritten (a
  // locked Keychain, a slow `security`) can never bring a signed-out sign-in back: anything issued before it is refused.
  const signOuts = input.signOuts ?? signOutFile()
  let signedOutAt = signOuts.load()
  const valid = (device: StoredDevice) => now() - device.lastSeen < DEVICE_IDLE_MS && device.created > signedOutAt
  let devices: StoredDevice[] = (store.load() ?? []).filter(valid)
  // Nodes the owner signed out. Until the list has been read once, no device that is not on this window's own list can
  // be checked, so none is let in. A later failed read keeps the last list read. A failed save makes this window's
  // list the truth for the rest of the session, so a sign-out here is never undone by re-reading an older file.
  const nodeStore = input.signedOutNodes ?? signedOutNodeFile()
  const firstRead = nodeStore.load()
  let blocked: SignedOutNode[] = firstRead ?? []
  let blockedKnown = firstRead !== undefined
  let blockedDirty = false

  let lastWrite = now()
  let listeners: http.Server[] = []
  let bound: { port: number; hosts: ReadonlySet<string>; addresses: ReadonlyArray<Address> } | undefined
  const connections = new Map<string, number>()
  let lastRefresh = now()
  // A store that failed a write cannot be trusted to read back either: from then on this session's own list is the
  // truth, so a device is never signed out because the Keychain was unavailable.
  let storeBroken = false
  const asyncStore =
    store.loadAsync && store.saveAsync ? { loadAsync: store.loadAsync, saveAsync: store.saveAsync } : undefined
  let reading: Promise<void> | undefined
  let saving: Promise<void> = Promise.resolve()
  let pending: ((stored: StoredDevice[]) => StoredDevice[])[] = []
  // Bumped by every write, so a background read that raced one is not adopted.
  let generation = 0
  // A background save holds the shared lock; a write made meanwhile sets `dirty` so it is re-read.
  let background = false
  let dirty = false
  // Identity verdicts per peer address: the owner is trusted for 10 minutes, anything else re-checked after 30 seconds
  // (so a transient tailscale error does not lock a device out, and a refused peer cannot make us spawn whois per request).
  type Verdict = Identity | { readonly kind: "local" }
  const peers = new Map<string, { verdict: Promise<Verdict>; until: number }>()
  const sockets = new Map<string, Set<Socket>>()
  const changeListeners = new Set<() => void>()
  // Owner nodes seen in this session, so "sign out every device" covers them even when the device list cannot be read.
  const seenNodes = new Map<string, string>()
  // Cookies just issued, per node, address and browser: reused for REISSUE_MS (memory only, never stored).
  const issued = new Map<string, { token: string; hash: string; at: number }>()
  let keepAwake: ChildProcess | undefined

  const changed = () => {
    for (const listener of changeListeners) listener()
  }
  // Every write starts from what is stored now, so two LocalCode windows never undo each other's changes.
  const live = (list: StoredDevice[]) => {
    signedOutAt = Math.max(signedOutAt, signOuts.load())
    const out = new Set(blocked.map((item) => item.node))
    return list.filter((device) => valid(device) && !(device.node && out.has(device.node)))
  }
  // Under a lock shared by every LocalCode window, so a sign-out cannot be undone by another window's write landing after
  // it. When the store cannot be read, the change applies to this window only and nothing is written.
  const write = (change: (stored: StoredDevice[]) => StoredDevice[]) => {
    generation++
    // A background write of this window holds the shared lock across its Keychain calls; this one cannot wait for it
    // here, so it goes ahead and the background write re-applies its own change on top when it finishes (`dirty`).
    if (background) dirty = true
    const lock = background ? <T,>(fn: () => T) => fn() : withLock
    lock(() => {
      const stored = store.load()
      if (stored === undefined) {
        devices = live(change(devices))
        return
      }
      devices = live(change(unsaved(stored)))
      if (store.save(devices) === false) {
        storeBroken = true
        log("could not save signed-in devices; keeping them for this session only")
      }
    })
    lastWrite = now()
    lastRefresh = now()
  }
  // Changes the signed-out list under the same lock. False when it could not be saved: the change then holds in this
  // window only.
  const writeBlocked = (change: (list: SignedOutNode[]) => SignedOutNode[]) => {
    let saved = false
    withLock(() => {
      const stored = blockedDirty ? undefined : nodeStore.load()
      if (stored === undefined) {
        blocked = change(blocked)
        blockedDirty = true
        return
      }
      blocked = change(stored)
      blockedKnown = true
      saved = nodeStore.save(blocked)
      if (!saved) blockedDirty = true
    })
    if (!saved) log("could not save the signed-out devices; this window keeps them for this session")
    return saved
  }
  // Another window may have signed devices out; adopt the stored lists and cut those devices' connections.
  const refresh = () => {
    if (now() - lastRefresh < STORE_REFRESH_MS) return
    lastRefresh = now()
    const nodes = blockedDirty ? undefined : nodeStore.load()
    if (nodes !== undefined) {
      blocked = nodes
      blockedKnown = true
    }
    if (storeBroken) {
      const kept = live(devices)
      for (const device of devices) if (!kept.includes(device)) cut(device.id)
      devices = kept
      return
    }
    if (!asyncStore) return adopt(store.load())
    // The Keychain read runs in the background; requests meanwhile use the list in memory, as they did between reads.
    if (reading) return
    const started = generation
    reading = asyncStore
      .loadAsync()
      .catch(() => undefined)
      .then((raw) => {
        // A write landed while reading: it started from a newer list than this read may have seen.
        if (generation !== started || pending.length > 0 || storeBroken) return
        adopt(raw)
      })
      .finally(() => (reading = undefined))
  }
  const adopt = (raw: StoredDevice[] | undefined) => {
    if (raw === undefined) return
    const stored = live(raw)
    if (stored.length !== raw.length) writeLater((list) => list)
    const keep = new Set(stored.map((device) => device.hash))
    for (const device of devices) if (!keep.has(device.hash)) cut(device.id)
    const seen = new Map(devices.map((device) => [device.hash, device.lastSeen]))
    devices = stored.map((device) => ({ ...device, lastSeen: Math.max(device.lastSeen, seen.get(device.hash) ?? 0) }))
  }
  // Writes made while serving a request (a sign-in, the hourly last-seen time, dropping an expired sign-in): applied in
  // memory at once, saved in the background under the same lock as every other write, in order. Stores without async
  // access (tests) save at once, as before.
  const writeLater = (change: (stored: StoredDevice[]) => StoredDevice[]) => {
    if (!asyncStore) return write(change)
    generation++
    devices = live(change(devices))
    pending.push(change)
    saving = saving.then(persist, persist)
  }
  const persist = async () => {
    const batch = pending.slice()
    if (batch.length === 0) return
    await withLockAsync(async () => {
      background = true
      try {
        let saved: StoredDevice[] | undefined
        // Twice at most: a write made meanwhile by this window (`dirty`) is read back and kept.
        for (let attempt = 0; attempt < 2; attempt++) {
          dirty = false
          const stored = storeBroken ? undefined : await asyncStore!.loadAsync().catch(() => undefined)
          if (stored === undefined) break // unreadable: the change holds in this window's memory only, as in write()
          const next = live(batch.reduce((list, change) => change(list), stored))
          if (!(await asyncStore!.saveAsync(next).catch(() => false))) {
            storeBroken = true
            log("could not save signed-in devices; keeping them for this session only")
            break
          }
          saved = next
          if (!dirty) break
        }
        pending = pending.filter((change) => !batch.includes(change))
        if (saved) devices = live(unsaved(saved))
      } finally {
        background = false
      }
    })
    lastWrite = now()
    lastRefresh = now()
    generation++
  }
  // Changes still waiting for the background save, applied to a list just read, so a device signed in a moment ago is
  // not dropped from memory by a read or another write.
  const unsaved = (list: StoredDevice[]) => pending.reduce((out, change) => change(out), list)
  const cut = (id: string) => {
    for (const socket of sockets.get(id) ?? []) socket.destroy()
    sockets.delete(id)
  }
  const peerAddress = (socket: Socket) => (socket.remoteAddress ?? "").replace(/^::ffff:/, "")

  // Of the cookie values presented, exactly one may belong to a sign-in from this node and peer address, so a value
  // tossed in from another port on this host is never taken as this device. (A page on another port can still overwrite
  // or flood the cookie; the device is then simply issued a new one.)
  let lastMiss = ""
  const findDevice = (tokens: ReadonlyArray<string>, peer: string, node: string) => {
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
    if (device.peer !== peer || (device.node !== undefined && device.node !== node)) {
      lastMiss = "sign-in from another device"
      return undefined
    }
    if (now() - device.lastSeen >= DEVICE_IDLE_MS) {
      writeLater((stored) => stored.filter((item) => item.hash !== device.hash))
      return undefined
    }
    const seen: StoredDevice = { ...device, lastSeen: now(), node }
    devices = devices.map((item) => (item === device ? seen : item))
    // A sign-in from before identity came from Tailscale learns its node now, so signing that node out covers it.
    if (device.node === undefined || now() - lastWrite > LAST_SEEN_WRITE_MS) {
      // Counted from now, so the background save is not asked again by every request until it lands.
      lastWrite = now()
      writeLater((stored) =>
        stored.map((item) => (item.hash === device.hash ? { ...item, lastSeen: seen.lastSeen, node } : item)),
      )
    }
    return seen
  }

  // An owner device without a usable cookie: issue one, recorded under its Tailscale node so it shows in the Mac's list
  // and can be signed out there.
  const signIn = (req: http.IncomingMessage, who: Extract<Identity, { kind: "owner" }>) => {
    const peer = peerAddress(req.socket)
    const browser = browserName(req.headers["user-agent"])
    const name = browser ? `${who.name}, ${browser}` : who.name
    const key = `${who.node}|${peer}|${browser}`
    const recent = issued.get(key)
    if (recent && now() - recent.at < REISSUE_MS) {
      const device = devices.find((item) => item.hash === recent.hash)
      if (device) return { device, token: recent.token }
    }
    const token = randomBytes(32).toString("base64url")
    const device: StoredDevice = {
      id: randomBytes(6).toString("hex"),
      name: name.slice(0, 64),
      // Always after the last "sign out every device", even within the same millisecond.
      created: Math.max(now(), signedOutAt + 1),
      lastSeen: now(),
      hash: sha256(token).toString("hex"),
      peer,
      node: who.node,
    }
    const known = devices.some((item) => item.node === who.node)
    writeLater((stored) => {
      // The newest sign-ins of this node, up to the cap; older ones (lost cookies) are dropped. Applied again when the
      // background save re-reads the list, so it must not add the device twice.
      const others = stored.filter((item) => item.hash !== device.hash)
      const same = others.filter((item) => item.node === who.node).sort((a, b) => b.lastSeen - a.lastSeen)
      const drop = new Set(same.slice(MAX_SIGNINS_PER_NODE - 1).map((item) => item.hash))
      return [...others.filter((item) => !drop.has(item.hash)), device]
    })
    issued.set(key, { token, hash: device.hash, at: now() })
    log(`signed in ${device.name} (Tailscale node ${who.node}) from ${peer}`)
    if (!known) alert(`${who.name} is using LocalCode on this Mac through your Tailscale account.`)
    changed()
    return { device, token }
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

  // A peer that is not the owner gets a plain page saying why, and nothing else: no routing, no body read.
  const refuse = (req: http.IncomingMessage, res: http.ServerResponse, who: Verdict) => {
    const address = peerAddress(req.socket)
    if (who.kind === "local") {
      log(`refused ${req.method} ${(req.url ?? "").slice(0, 120)} from ${address}: a connection from this Mac itself`)
      return void req.socket.destroy()
    }
    log(`refused ${req.method} ${(req.url ?? "").slice(0, 120)} from ${address}: ${who.kind === "other" ? "another Tailscale account" : "Tailscale could not say who it is"}`)
    if (who.kind === "other")
      return respond(
        res,
        403,
        page(
          "This LocalCode belongs to another Tailscale account",
          "Only devices signed in to the same Tailscale account as the Mac can use it. To use LocalCode from this device, sign it in to that account in the Tailscale app.",
        ),
        { connection: "close" },
      )
    return respond(
      res,
      503,
      page(
        "Could not check this device",
        "LocalCode on your Mac could not ask Tailscale who this device belongs to. Check that Tailscale is on, on this device and on your Mac, then reload this page.",
      ),
      { connection: "close", "retry-after": "30" },
    )
  }

  // True when signed out, undefined when that cannot be known (the list was never readable): refused either way.
  const isSignedOut = (node: string) =>
    blocked.some((item) => item.node === node) ? true : blockedKnown ? false : undefined

  // Identity, enforced per request before any routing (a paused socket is not enough: Bun keeps parsing it).
  const handle = (req: http.IncomingMessage, res: http.ServerResponse) => {
    const address = peerAddress(req.socket)
    req.pause()
    void verdict(address).then((who) => {
      if (who.kind !== "owner") return refuse(req, res, who)
      seenNodes.set(who.node, who.name)
      // route() pipes the body upstream, which resumes it; nothing is read before then.
      route(req, res, who)
    })
  }

  const route = (req: http.IncomingMessage, res: http.ServerResponse, who: Extract<Identity, { kind: "owner" }>) => {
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

    // Fetch Metadata first (other ports on this host are same-site, so SameSite alone would let them through), then
    // Origin for anything that changes state. Before any cookie is issued: identity comes from the network, so a page
    // from another site open on the owner's phone must get nothing here.
    const site = req.headers["sec-fetch-site"]
    if (site !== undefined && site !== "same-origin" && site !== "none")
      return respond(res, 403, page("Blocked", "Cross-site request."))
    if (!readOnly && req.headers.origin !== `http://${req.headers.host}`)
      return respond(res, 403, page("Blocked", "Cross-site request."))

    refresh()
    const out = isSignedOut(who.node)
    if (out === undefined)
      return respond(
        res,
        503,
        page("Could not check this device", "LocalCode on your Mac could not read its list of signed-out devices. Try again in a moment."),
        { "retry-after": "10" },
      )
    if (out)
      return respond(
        res,
        403,
        page("This device was signed out on your Mac", "Allow it again from LocalCode on your Mac."),
      )

    // The app's icons and manifest are public build files: iOS fetches the Home Screen icon without cookies, so these
    // never issue a sign-in.
    const publicAsset =
      readOnly &&
      /^\/(favicon\.ico|site\.webmanifest|icons\/[a-z0-9_-]+\/[a-z0-9_.-]+\.(png|ico|svg))$/.test(canonical)

    lastMiss = ""
    let device = findDevice(cookies(req.headers.cookie, COOKIE), peerAddress(req.socket), who.node)
    if (!device && !publicAsset) {
      const fresh = signIn(req, who)
      device = fresh.device
      // Set here so every response below carries it (writeHead merges headers set this way).
      res.setHeader("set-cookie", `${COOKIE}=${fresh.token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${COOKIE_MAX_AGE}`)
    }
    // Links from the pairing codes of earlier versions (a saved QR code, a Home Screen bookmark) just open LocalCode.
    if (readOnly && /^\/auth\/(connect|wait)\/[A-Za-z0-9_-]{1,128}$/.test(canonical))
      return respond(res, 303, "", { location: "/?open=current" })
    // "Continue on phone" (/phone on the Mac): the QR code opens one chat. Answered here, before the app loads, with
    // the app's own URL for it, built from the Host this phone used (already checked against the allow-list above), so
    // the origin always matches the one the app keys its server by. The sign-in cookie rides on this redirect.
    const opening = readOnly ? openTarget(rawPath) : undefined
    if (opening) return respond(res, 303, "", { location: sessionPath(`http://${(req.headers.host ?? "").toLowerCase()}`, opening) })
    if (blockedRoute(canonical, method))
      return respond(res, 403, page("Not available from a phone", "Do this in LocalCode on your Mac."))
    // The chat open on the Mac right now: the phone opens it from its Home Screen icon.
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

  const verdict = (address: string): Promise<Verdict> => {
    if (isLocal(address)) return Promise.resolve({ kind: "local" })
    let entry = peers.get(address)
    if (!entry || entry.until <= now()) {
      // Anything that goes wrong asking Tailscale is a refusal, never a pass.
      const check = identify(address).then(
        (who): Verdict => (who?.kind === "owner" && who.node ? who : who?.kind === "other" ? who : { kind: "unknown" }),
        (): Verdict => ({ kind: "unknown" }),
      )
      const fresh = { verdict: check, until: now() + 30_000 }
      peers.set(address, fresh)
      void check.then((who) => {
        if (who.kind === "owner") fresh.until = now() + 10 * 60_000
      })
      entry = fresh
    }
    return entry.verdict
  }

  // Early drop for this Mac's own addresses and a per-peer connection cap; the per-request check in handle is the gate.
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
    void verdict(address).then((who) => {
      if (who.kind === "local") socket.destroy()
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

  const state = (problem?: State["problem"]): State => {
    // One entry per Tailscale node (its browsers together), newest first; older sign-ins without a node stand alone.
    const groups = new Map<string, StoredDevice[]>()
    for (const device of devices) {
      const key = device.node ? `node:${device.node}` : `id:${device.id}`
      groups.set(key, [...(groups.get(key) ?? []), device])
    }
    const list = [...groups.values()].map((group) => {
      const latest = group.reduce((a, b) => (b.lastSeen > a.lastSeen ? b : a))
      return {
        id: latest.id,
        name: latest.name,
        created: Math.min(...group.map((item) => item.created)),
        lastSeen: latest.lastSeen,
      }
    })
    return {
      port: bound?.port ?? 0,
      addresses: bound?.addresses ?? [],
      devices: list.sort((a, b) => b.lastSeen - a.lastSeen),
      signedOut: blocked.map(({ node, name, at }) => ({ node, name, at })),
      ...(problem ? { problem } : {}),
    }
  }

  const stop = async () => {
    peers.clear()
    issued.clear()
    bound = undefined
    keepAwake?.kill()
    keepAwake = undefined
    await closeListeners()
    for (const set of sockets.values()) for (const socket of set) socket.destroy()
    sockets.clear()
    changed()
  }

  // Signs out these sign-ins and their Tailscale nodes (and any other nodes given). False when something could not be
  // saved.
  const signOutDevices = (chosen: ReadonlyArray<StoredDevice>, extra: ReadonlyMap<string, string> = new Map()) => {
    const nodes = new Map<string, string>(extra)
    for (const device of chosen) if (device.node) nodes.set(device.node, device.name.split(",")[0]!.trim() || device.name)
    const at = now()
    const kept = nodes.size === 0 || writeBlocked((list) => [
      ...list.filter((item) => !nodes.has(item.node)),
      ...[...nodes].map(([node, name]) => ({ node, name, at })),
    ])
    const hashes = new Set(chosen.map((device) => device.hash))
    const gone = devices.filter((device) => hashes.has(device.hash) || (device.node && nodes.has(device.node)))
    write((stored) => stored.filter((item) => !hashes.has(item.hash) && !(item.node && nodes.has(item.node))))
    for (const device of gone) cut(device.id)
    for (const key of [...issued.keys()]) if (nodes.has(key.split("|")[0]!)) issued.delete(key)
    for (const [node, name] of nodes) log(`signed out ${name} (Tailscale node ${node})`)
    return kept && !storeBroken
  }

  return {
    state: () => (bound ? state() : undefined),
    /** The chat open on the Mac, so the phone lands in it; undefined on the home screen. */
    setCurrentSession: (sessionID: string | undefined) => {
      currentSession = sessionID && /^[A-Za-z0-9_-]{1,128}$/.test(sessionID) ? sessionID : undefined
    },
    /** Called whenever the device lists change. */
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
    /**
     * Signs out one device (an id from State.devices): every sign-in of its Tailscale node ends and the node is refused
     * until allowed again. False when the device is unknown or the sign-out could not be saved.
     */
    signOut: (id: string) => {
      const device = devices.find((item) => item.id === id)
      if (!device) return false
      const chosen = device.node ? devices.filter((item) => item.node === device.node) : [device]
      const ok = signOutDevices(chosen)
      changed()
      return ok
    },
    /** Lets a signed-out device (a node from State.signedOut) in again. False when that could not be saved. */
    allow: (node: string) => {
      if (!blocked.some((item) => item.node === node)) return false
      const ok = writeBlocked((list) => list.filter((item) => item.node !== node))
      // Its next request is checked afresh.
      peers.clear()
      log(`allowed ${node} again`)
      changed()
      return ok
    },
    /**
     * Signs every device out; none is let in again until the owner allows it. False when the sign-out could not be
     * saved, so other windows may still accept them.
     */
    revoke: () => {
      // Strictly after every sign-in so far, even when two happen in the same millisecond.
      signedOutAt = Math.max(now(), ...devices.map((device) => device.created))
      const kept = signOuts.save(signedOutAt)
      const ok = signOutDevices([...devices], seenNodes)
      write(() => [])
      for (const id of [...sockets.keys()]) cut(id)
      if (!kept) log("could not save the sign-out time; other LocalCode windows may still accept signed-out devices")
      changed()
      return kept && ok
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

/** Who the peer at this Tailscale address is, asked of Tailscale on this Mac. Any failure is "unknown" (refused). */
export async function tailscaleIdentity(address: string): Promise<Identity> {
  if (!isTailscale(address)) return { kind: "other" }
  try {
    const [status, peer] = await Promise.all([Tailscale.rawStatus(false), Tailscale.whois(address)])
    return identityOf(status, peer)
  } catch {
    return { kind: "unknown" }
  }
}

/** The owner only when the peer's node belongs to this Mac's own Tailscale user and is neither tagged nor shared in. */
export function identityOf(status: any, whois: any): Identity {
  const self = status?.Self?.UserID
  if (self === undefined || self === null || self === 0 || !whois?.Node) return { kind: "unknown" }
  if (!sameUser(status, whois)) return { kind: "other" }
  const node = String(whois.Node.StableID || whois.Node.ID || "")
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(node)) return { kind: "unknown" }
  return { kind: "owner", node, name: nodeName(whois.Node) }
}

// A shared-in node keeps its sharer's identity (and names a Sharer), so it never matches; a tagged node has no user, so
// it never matches. When whois gives both the node's user and a profile, they must agree.
export function sameUser(status: any, whois: any) {
  const self = status?.Self?.UserID
  const node = whois?.Node
  if (node?.Tags?.length || (node?.Sharer !== undefined && node?.Sharer !== 0)) return false
  const profile = whois?.UserProfile?.ID
  if (profile !== undefined && node?.User !== undefined && String(profile) !== String(node.User)) return false
  const owner = profile ?? node?.User
  return self !== undefined && self !== 0 && owner !== undefined && owner !== 0 && String(owner) === String(self)
}

/** The device's name in the Mac's list: its Tailscale host name and OS, as plain text. */
export function nodeName(node: any) {
  const clean = (value: unknown) =>
    String(value ?? "")
      .replace(/[^A-Za-z0-9 ._'-]/g, "")
      .trim()
      .slice(0, 40)
  const host =
    clean(node?.Hostinfo?.Hostname) || clean(node?.ComputedName) || clean(String(node?.Name ?? "").split(".")[0]) || "device"
  const system = clean(node?.Hostinfo?.OS)
  return system && !host.toLowerCase().includes(system.toLowerCase()) ? `${host} (${system})` : host
}

/** The browser, as a fixed label (never text from the User-Agent itself). */
export function browserName(agent: string | undefined) {
  const ua = agent ?? ""
  return /CriOS|Chrome/.test(ua) ? "Chrome" : /FxiOS|Firefox/.test(ua) ? "Firefox" : /Safari/.test(ua) ? "Safari" : ""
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
  const browser = browserName(ua)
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

// The pages the proxy itself serves (refusals): LocalCode's mark and colours, light or dark with the system,
// no script, safe-area aware.
function page(title: string, body: string) {
  const escape = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)
  const mark = `<svg viewBox="2 2 28 28" width="44" height="44" aria-hidden="true"><g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter"><path d="M4 27V13L16 5L28 13V27Z"/><path d="M11 17.5L13.5 20L11 22.5"/></g><rect x="17" y="17.5" width="5" height="5" fill="#5f87ff"/></svg>`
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
</style></head><body><main><div class="brand">${mark}<span>localcode</span><span class="tag">experimental</span></div><h1>${escape(title)}</h1><p>${escape(body)}</p></main></body></html>`
}

// A notification on the Mac the first time a device signs in, so one the owner did not expect is visible. The message
// is an argument to the script, never part of its source.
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

// Devices the owner signed out, by Tailscale node, in a 0600 file in the owner's 0700 run folder. A file that exists
// but cannot be read or parsed is "unknown", never "nobody signed out".
function signedOutNodeFile(): SignedOutStore {
  const file = path.join(
    process.env.LOCALCODE_AGENT_RUN_DIR || path.join(os.homedir(), ".local", "share", "localcode-agent", "run"),
    "remote-signed-out-devices.json",
  )
  return {
    load: () => {
      let text: string
      try {
        text = readFileSync(file, "utf8")
      } catch (error: any) {
        return error?.code === "ENOENT" ? [] : undefined
      }
      try {
        const value = JSON.parse(text)
        if (!Array.isArray(value)) return undefined
        return value
          .filter((item) => typeof item?.node === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(item.node))
          .map((item) => ({
            node: item.node,
            name: String(item.name ?? "").slice(0, 64),
            at: Number.isFinite(item.at) ? item.at : 0,
          }))
      } catch {
        return undefined
      }
    },
    save: (list) => {
      try {
        mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
        writeFileSync(file + ".tmp", JSON.stringify(list), { mode: 0o600 })
        renameSync(file + ".tmp", file)
        return true
      } catch {
        return false
      }
    },
  }
}

// What the proxy refused, and why: an audit trail for the owner and for debugging a phone that cannot load something.
// Never contains tokens; paths from old pairing links are cut before the code.
// Appended in the background, in order: a refused request must not stall the proxy on a disk write.
let auditQueue: Promise<void> = Promise.resolve()
function auditLog(line: string) {
  const dir = process.env.LOCALCODE_AGENT_RUN_DIR || path.join(os.homedir(), ".local", "share", "localcode-agent", "run")
  const safe = line.replace(/(\/auth\/(connect|wait)\/)[A-Za-z0-9_-]+/g, "$1…")
  const entry = `${new Date().toISOString()} ${safe}\n`
  auditQueue = auditQueue
    .then(() => mkdir(dir, { recursive: true, mode: 0o700 }))
    .then(() => appendFile(path.join(dir, "remote-access.log"), entry, { mode: 0o600 }))
    .catch(() => {})
}

// The same lock, waited for without blocking the event loop.
async function fileLockAsync<T>(fn: () => Promise<T>): Promise<T> {
  const dir = path.join(os.homedir(), ".local", "share", "localcode-agent", "remote-devices.lock")
  await mkdir(path.dirname(dir), { recursive: true, mode: 0o700 })
  const deadline = Date.now() + 3000
  while (true) {
    try {
      await mkdir(dir, { mode: 0o700 })
      break
    } catch {
      try {
        if (Date.now() - (await stat(dir)).mtimeMs > 10_000) await rm(dir, { recursive: true, force: true })
      } catch {}
      if (Date.now() > deadline) break
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
  }
  try {
    return await fn()
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

// A lock directory shared by every LocalCode process of this user; a lock older than 10 s is from a crashed process.
// Taken synchronously only by the owner's own actions (sign out, allow, sign everyone out), which wait for the save.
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

// A program's output without blocking the event loop; the error carries its exit code as `code`.
function run(file: string, args: string[], timeout = 5000) {
  return new Promise<string>((resolve, reject) =>
    execFile(file, args, { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"] } as any, (error, stdout) =>
      error ? reject(error) : resolve(String(stdout)),
    ),
  )
}

// Signed-in devices: only token hashes. macOS keeps them in the login Keychain; elsewhere a 0600 file.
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
            /^\d{1,3}(\.\d{1,3}){3}$/.test(item.peer) &&
            (item.node === undefined || (typeof item.node === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(item.node))),
        )
        .map((item) => ({
          id: String(item.id).slice(0, 32),
          name: String(item.name).slice(0, 64),
          created: item.created,
          lastSeen: item.lastSeen,
          hash: item.hash,
          peer: item.peer,
          ...(item.node ? { node: item.node as string } : {}),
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
    loadAsync: () =>
      readFile(file, "utf8").then(parse, (error: any) => (error?.code === "ENOENT" ? [] : undefined)),
    saveAsync: async (list) => {
      try {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
        await writeFile(file + ".tmp", JSON.stringify(list), { mode: 0o600 })
        await chmod(file + ".tmp", 0o600)
        await rename(file + ".tmp", file)
        return true
      } catch {
        return false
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
      loadAsync: async () => {
        if (!existsSync(keychain)) return undefined
        return run("/usr/bin/security", [
          "find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", keychain,
        ]).then(
          (stdout) => parse(stdout),
          (error: any) => (error?.code === 44 ? [] : undefined),
        )
      },
      saveAsync: async (list) => {
        if (!existsSync(keychain)) return false
        if (list.length === 0)
          return run("/usr/bin/security", ["delete-generic-password", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, keychain])
            .then(() => true, (error: any) => error?.code === 44)
        return run("/usr/bin/security", [
          "add-generic-password", "-U", "-s", KEYCHAIN_SERVICE, "-a", KEYCHAIN_ACCOUNT, "-w", JSON.stringify(list), keychain,
        ]).then(() => true, () => false)
      },
      // Only hashes and labels pass through argv; none of it signs anyone in. Writes land in order: the synchronous
      // ones block, the background ones are queued one after another under the shared lock.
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
    // A Mac serving with nobody logged in (LocalCode started at boot) has a locked login Keychain. Sign-ins then live in
    // a 0600 file in the owner's 0700 data folder as well, so they survive restarts. Both hold
    // only token hashes; the lists are merged on read.
    const merge = (fromKeychain: StoredDevice[] | undefined, fromFile: StoredDevice[] | undefined) => {
      if (fromKeychain === undefined && fromFile === undefined) return undefined
      const merged = new Map<string, StoredDevice>()
      for (const device of [...(fromFile ?? []), ...(fromKeychain ?? [])]) {
        const seen = merged.get(device.id)
        if (!seen || device.lastSeen > seen.lastSeen) merged.set(device.id, device)
      }
      return [...merged.values()]
    }
    return {
      load: () => merge(keychainStore.load(), fileStore.load()),
      save: (list) => {
        const inFile = fileStore.save(list)
        const inKeychain = keychainStore.save(list)
        return inFile || inKeychain
      },
      loadAsync: async () => {
        const [fromKeychain, fromFile] = await Promise.all([keychainStore.loadAsync!(), fileStore.loadAsync!()])
        return merge(fromKeychain, fromFile)
      },
      saveAsync: async (list) => {
        const inFile = await fileStore.saveAsync!(list)
        const inKeychain = await keychainStore.saveAsync!(list)
        return inFile || inKeychain
      },
    }
  }
  return fileStore
}
