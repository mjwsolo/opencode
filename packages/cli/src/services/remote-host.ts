export * as RemoteHost from "./remote-host"

import { chmodSync, lstatSync, mkdirSync, rmSync, statSync } from "node:fs"
import net from "node:net"
import os from "node:os"
import path from "node:path"
import { encode } from "uqr"
import { RemoteAccess } from "./remote-access"

// `localcode host`: phone access without a terminal. The same RemoteAccess the TUI's /remote drives (its header
// documents the security model, unchanged here), started at launch instead of when the owner types /remote, and driven
// through a unix socket that only this user can open. There is nothing to pair: a device signed in to this Mac's
// Tailscale account just opens the link. The socket is where the owner signs devices out and allows them again.
//
// Protocol: one JSON object per line in, one JSON object per line out.
//   {"op":"state"}                 -> the RemoteAccess State (port, addresses, devices, signedOut, problem)
//   {"op":"link"}                  -> {"link", "qr"}: the address to open on a phone, as text and a terminal QR code
//   {"op":"signout","id":"..."}    -> {"ok":boolean}: signs out a device (an id from state.devices) until allowed again
//   {"op":"allow","node":"..."}    -> {"ok":boolean}: lets a signed-out device (a node from state.signedOut) in again
//   {"op":"revoke"}                -> {"ok":boolean}: signs out every device
//   anything else                  -> {"error":"..."}

const RETRY_MS = 30_000
const WATCH_MS = 10_000
const MAX_LINE = 4096

/** The launcher's run directory; LOCALCODE_AGENT_RUN_DIR is set by LocalCode's own launcher and tests only. */
export function runDir() {
  return process.env.LOCALCODE_AGENT_RUN_DIR || path.join(os.homedir(), ".local", "share", "localcode-agent", "run")
}

/** LocalCode's supervisor on loopback, as passed by the launcher. */
export function localControl() {
  const url = process.env.LOCALCODE_CONTROL_URL ?? ""
  const token = process.env.LOCALCODE_CONTROL_TOKEN ?? ""
  if (!token || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(url)) return undefined
  return { url, token }
}

export function phoneSettings(info: any): RemoteAccess.PhoneSettings {
  const session = info?.session ?? {}
  return {
    sandbox: session.sandbox !== false,
    sandbox_network: session.sandbox_network !== false,
    permissions: session.permissions === "autoaccept" ? "autoaccept" : "prompt",
    disabled_skills: Array.isArray(session.disabled_skills) ? session.disabled_skills : [],
    // "on" is the old on/off setting, read as medium as the Mac reads it.
    reasoning:
      session.reasoning === "on"
        ? "medium"
        : RemoteAccess.THINKING.includes(session.reasoning)
          ? session.reasoning
          : "off",
    project_context: session.project_context !== false,
    experimental: info?.experimental?.enabled === true,
  }
}

/** The /permissions and /skills switches, through the same settings file the Mac's dialogs write. */
export function settingsAccess(config: { get: () => Promise<any>; update: (fn: (draft: any) => void) => Promise<any> }) {
  return {
    get: () => config.get().then(phoneSettings),
    set: (change: Partial<RemoteAccess.PhoneSettings>) =>
      config
        .update((draft) => {
          const session = ((draft as any).session ??= {})
          for (const [key, value] of Object.entries(change)) {
            // The one Experimental features switch lives outside the session settings, as on the Mac.
            if (key === "experimental") ((draft as any).experimental ??= {}).enabled = value
            else if (key === "disabled_skills" && Array.isArray(value) && value.length === 0) delete session[key]
            else session[key] = value
          }
        })
        .then(phoneSettings),
  }
}

/** The address a phone opens, as the /remote dialog shows it. */
export function shareLink(state: RemoteAccess.State) {
  const first = state.addresses[0]
  if (!first) return undefined
  return `http://${first.host}:${state.port}/`
}

type Remote = Pick<RemoteAccess.Host, "start" | "state" | "signOut" | "allow" | "revoke" | "stop" | "onChange">

export async function serve(input: {
  readonly remote: Remote
  readonly socket: string
  /** This Mac's Tailscale addresses now, to notice when they change. */
  readonly discover?: () => ReadonlyArray<RemoteAccess.Address>
  readonly log?: (line: string) => void
  readonly retryMs?: number
  readonly watchMs?: number
}) {
  const remote = input.remote
  const log = input.log ?? ((line: string) => void process.stderr.write(`localcode host: ${line}\n`))
  const discover = input.discover ?? RemoteAccess.addresses
  const retryMs = input.retryMs ?? RETRY_MS
  let last: RemoteAccess.State = { port: 0, addresses: [], devices: [], signedOut: [] }
  let failure: string | undefined
  let lastAttempt = 0
  let summary = ""
  let stopped = false
  let starting: Promise<void> | undefined

  const describe = () => {
    if (failure) return `not sharing: ${failure}`
    if (last.problem) return `not sharing: ${problemText(last.problem)}; retrying every ${Math.round(retryMs / 1000)} s`
    return `sharing on ${last.addresses.map((address) => `http://${address.host}:${last.port}`).join(", ")}`
  }
  const note = () => {
    const next = describe()
    if (next !== summary) log(next)
    summary = next
  }
  const attempt = () =>
    (starting ??= (async () => {
      lastAttempt = Date.now()
      try {
        last = await remote.start()
        failure = undefined
      } catch (error) {
        failure = error instanceof Error ? error.message : String(error)
        last = { port: 0, addresses: [], devices: [], signedOut: [] }
      }
      if (!stopped) note()
    })().finally(() => {
      starting = undefined
    }))

  const current = (): RemoteAccess.State & { error?: string } => {
    const live = remote.state()
    if (live) return live
    return { ...last, port: 0, addresses: [], ...(failure ? { error: failure } : {}) }
  }

  let devices = -1
  let signedOut = -1
  const unsubscribe = remote.onChange(() => {
    const now = remote.state()
    if (!now) return
    if (devices >= 0 && now.devices.length !== devices) log(`${now.devices.length} signed-in device(s)`)
    if (signedOut >= 0 && now.signedOut.length !== signedOut) log(`${now.signedOut.length} signed-out device(s)`)
    devices = now.devices.length
    signedOut = now.signedOut.length
  })

  const handle = async (line: string): Promise<unknown> => {
    let request: any
    try {
      request = JSON.parse(line)
    } catch {
      return { error: "not JSON" }
    }
    if (request === null || typeof request !== "object" || Array.isArray(request)) return { error: "not an object" }
    switch (request.op) {
      case "state":
        return current()
      case "link": {
        const state = remote.state()
        if (!state) return { error: `not sharing: ${failure ?? problemText(last.problem)}` }
        const link = shareLink(state)
        if (!link) return { error: "not sharing: no Tailscale address" }
        return { link, qr: terminalQR(link) }
      }
      case "signout":
        if (typeof request.id !== "string" || request.id.length > 128) return { error: "id must be a string" }
        return { ok: remote.signOut(request.id) }
      case "allow":
        if (typeof request.node !== "string" || request.node.length > 128) return { error: "node must be a string" }
        return { ok: remote.allow(request.node) }
      case "revoke":
        return { ok: remote.revoke() }
      default:
        return { error: `unknown op: ${String(request.op).slice(0, 40)}` }
    }
  }

  const server = net.createServer((connection) => {
    let buffer = ""
    let queue = Promise.resolve()
    connection.setEncoding("utf8")
    connection.on("error", () => {})
    connection.on("data", (chunk: string) => {
      buffer += chunk
      if (buffer.length > MAX_LINE && !buffer.slice(0, MAX_LINE).includes("\n")) {
        connection.end(JSON.stringify({ error: "request too long" }) + "\n")
        connection.destroy()
        return
      }
      let index: number
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (!line) continue
        // In order, one reply per request, even when a request waits on something.
        queue = queue.then(async () => {
          const reply = await handle(line).catch((error) => ({ error: String(error?.message ?? error) }))
          if (!connection.destroyed) connection.write(JSON.stringify(reply) + "\n")
        })
      }
    })
  })

  await listen(server, input.socket)
  log(`control socket ${input.socket}`)
  await attempt()

  // While sharing, notice new Tailscale addresses (start() re-binds only when they changed); while not, retry.
  const timer = setInterval(() => {
    if (stopped || starting) return
    const live = remote.state()
    if (!live) {
      if (Date.now() - lastAttempt >= retryMs) void attempt()
      return
    }
    const found = discover()
    const same =
      found.length === live.addresses.length && found.every((item) => live.addresses.some((have) => have.host === item.host))
    if (!same) void attempt()
  }, input.watchMs ?? WATCH_MS)
  timer.unref?.()

  return {
    state: current,
    /** Stops sharing, closes the socket and removes its file. */
    close: async () => {
      if (stopped) return
      stopped = true
      clearInterval(timer)
      unsubscribe()
      await starting?.catch(() => {})
      await new Promise<void>((resolve) => server.close(() => resolve()))
      rmSync(input.socket, { force: true })
      await remote.stop()
      log("stopped sharing")
    },
  }
}

/**
 * The link's QR code as terminal text, drawn as LocalCode's /remote dialog draws it at its smallest size: uqr with the
 * full four-module quiet zone and boosted error correction, two modules per character (light modules are blocks).
 */
export function terminalQR(link: string) {
  const { size, data } = encode(link, { border: 4, boostEcc: true })
  const lines: string[] = []
  for (let y = 0; y < size; y += 2) {
    const top = data[y]!
    const bottom = data[y + 1]
    lines.push(top.map((dark, x) => (dark ? (bottom?.[x] ? " " : "\u2584") : bottom?.[x] ? "\u2580" : "\u2588")).join(""))
  }
  return lines.join("\n")
}

function problemText(problem: RemoteAccess.State["problem"]) {
  if (problem === "no-tailscale") return "Tailscale is not connected"
  if (problem === "no-tailscale-cli") return "Tailscale is not installed"
  if (problem === "network-overlap") return "another network uses Tailscale's address range"
  return "starting"
}

// The socket lives in the run directory, kept owner-only (0700), and is itself 0600: only this user reaches it.
// (Node has no peer-credential call, so the directory and file modes are the check.)
async function listen(server: net.Server, socket: string) {
  const dir = path.dirname(socket)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const info = statSync(dir)
  if (typeof process.getuid === "function" && info.uid !== process.getuid())
    throw new Error(`${dir} belongs to another user`)
  if ((info.mode & 0o077) !== 0) chmodSync(dir, 0o700)
  const existing = (() => {
    try {
      return lstatSync(socket)
    } catch {
      return undefined
    }
  })()
  if (existing) {
    if (!existing.isSocket()) throw new Error(`${socket} exists and is not a socket`)
    if (await answers(socket)) throw new Error("another LocalCode host is already running")
    rmSync(socket, { force: true })
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject)
    server.listen(socket, () => {
      server.off("error", reject)
      resolve()
    })
  })
  chmodSync(socket, 0o600)
}

function answers(socket: string) {
  return new Promise<boolean>((resolve) => {
    const probe = net.connect(socket)
    probe.once("connect", () => {
      probe.destroy()
      resolve(true)
    })
    probe.once("error", () => resolve(false))
  })
}
