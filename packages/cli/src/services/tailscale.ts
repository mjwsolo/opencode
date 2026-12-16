export * as Tailscale from "./tailscale"

import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync, statSync } from "node:fs"
import http from "node:http"
import os from "node:os"
import path from "node:path"

// Tailscale for /remote: find it, read its state, and set it up from inside LocalCode so the owner never leaves the
// terminal on the Mac. Two macOS variants are supported:
// - "app": Tailscale.app (Mac App Store or Tailscale's standalone package, which is what LocalCode installs). Its CLI
//   lives in the root-owned app bundle.
// - "daemon": Tailscale's open-source tailscaled as a system service (for example from Homebrew). Its local API is a
//   root-owned unix socket; it is trusted only when the service's program is root-owned too, so a process running as
//   the owner cannot have replaced it.
// Installing asks first and shows the download size (LocalCode never downloads silently, and asks for the size only
// after the owner chose to install). The package is copied into a root-only folder inside the password-protected step
// and installed only when Apple confirms it is notarized and signed by Tailscale Inc., so nothing running as the owner
// can swap it while the password dialog is open.

export const IPHONE_APP_URL = "https://apps.apple.com/app/tailscale/id1470499037"
const SOCKET = "/var/run/tailscaled.socket"
const APP_CLI = "/Applications/Tailscale.app/Contents/MacOS/Tailscale"
const PKG_URL = "https://pkgs.tailscale.com/stable/Tailscale-latest-macos.pkg"
const PKG_SIGNER = "Developer ID Installer: Tailscale Inc. (W5364U7YZB)"

export type Phone = { readonly name: string; readonly online: boolean }

export type Status = {
  /** Which Tailscale this Mac has, if any. */
  readonly installed: "daemon" | "app" | "none"
  /** Tailscale's backend state: NeedsLogin, Running, Stopped, Starting, NoState, NeedsMachineAuth. */
  readonly backend?: string
  /** The sign-in link while Tailscale waits for one. */
  readonly authURL?: string
  /** This Mac's Tailscale name, for messages. */
  readonly name?: string
  /** iPhones and iPads signed in to the same Tailscale account. */
  readonly phones: ReadonlyArray<Phone>
  /** How LocalCode can install Tailscale here when it is missing: Tailscale's signed package. */
  readonly install?: "pkg"
}

// ---- reading state -------------------------------------------------------------------------------------------------

function trustedSocket() {
  try {
    const info = statSync(SOCKET)
    return info.isSocket() && info.uid === 0 && trustedDaemonProgram() ? SOCKET : undefined
  } catch {
    return undefined
  }
}

/** The same check without blocking the event loop: the identity checks of the phone proxy go through here. */
async function trustedSocketAsync() {
  try {
    const info = statSync(SOCKET)
    return info.isSocket() && info.uid === 0 && (await trustedDaemonProgramAsync()) ? SOCKET : undefined
  } catch {
    return undefined
  }
}

// A root-owned socket is only as trustworthy as the program serving it: a tailscaled started from a folder the owner can
// write (Homebrew's, or Intel Homebrew's /usr/local/bin) could have been replaced by anything running as the owner. The
// service's settings file is readable by root only, so the running process's own program is checked instead.
let daemonCheck: { at: number; ok: boolean } | undefined
let daemonChecking: Promise<boolean> | undefined
const DAEMON_CHECK_MS = 10_000

function daemonProgramOk(line: string) {
  const [user, ...rest] = line.trim().split(/\s+/)
  const program = rest.join(" ")
  return user === "root" && program.startsWith("/") && rootOwnedChain(program)
}

function trustedDaemonProgram() {
  if (daemonCheck && Date.now() - daemonCheck.at < DAEMON_CHECK_MS) return daemonCheck.ok
  let ok = false
  try {
    const pids = execFileSync("/usr/bin/pgrep", ["-x", "tailscaled"], { encoding: "utf8", timeout: 2000 }).trim().split(/\s+/)
    if (pids.length && pids[0]) {
      ok = pids.every((pid) =>
        daemonProgramOk(execFileSync("/bin/ps", ["-o", "user=,comm=", "-p", pid], { encoding: "utf8", timeout: 2000 })),
      )
    }
  } catch {
    // No tailscaled process: the socket belongs to Tailscale.app's network extension, which macOS protects.
    ok = true
  }
  daemonCheck = { at: Date.now(), ok }
  return ok
}

const output = (file: string, args: string[]) =>
  new Promise<string>((resolve, reject) =>
    execFile(file, args, { encoding: "utf8", timeout: 2000 }, (error, stdout) => (error ? reject(error) : resolve(stdout))),
  )

function trustedDaemonProgramAsync(): Promise<boolean> {
  if (daemonCheck && Date.now() - daemonCheck.at < DAEMON_CHECK_MS) return Promise.resolve(daemonCheck.ok)
  daemonChecking ??= (async () => {
    let ok = false
    try {
      const pids = (await output("/usr/bin/pgrep", ["-x", "tailscaled"])).trim().split(/\s+/)
      if (pids.length && pids[0]) {
        const lines = await Promise.all(pids.map((pid) => output("/bin/ps", ["-o", "user=,comm=", "-p", pid])))
        ok = lines.every(daemonProgramOk)
      }
    } catch {
      ok = true
    }
    daemonCheck = { at: Date.now(), ok }
    return ok
  })().finally(() => (daemonChecking = undefined))
  return daemonChecking
}

/** True when the file and every folder above it are owned by root and writable by no one else. */
function rootOwnedChain(file: string) {
  try {
    let dir = realpathSync(file)
    while (true) {
      const info = statSync(dir)
      if (info.uid !== 0 || info.mode & 0o022) return false
      const up = path.dirname(dir)
      if (up === dir) return true
      dir = up
    }
  } catch {
    return false
  }
}

// The app bundle's CLI, only when the bundle is root-owned and not writable by others.
function trustedAppCLI() {
  try {
    const real = realpathSync(APP_CLI)
    let dir = real
    while (true) {
      const info = statSync(dir)
      if (info.uid !== 0 || info.mode & 0o022) return undefined
      const up = path.dirname(dir)
      if (up === dir || dir === "/Applications") return real
      dir = up
    }
  } catch {
    return undefined
  }
}


async function localAPI(pathname: string, timeout = 5000) {
  const socketPath = await trustedSocketAsync()
  if (!socketPath) throw new Error("tailscaled is not running")
  return new Promise<any>((resolve, reject) => {
    const req = http.request(
      { socketPath, path: pathname, headers: { host: "local-tailscaled.sock" }, timeout },
      (res) => {
        let body = ""
        res.setEncoding("utf8")
        res.on("data", (chunk) => (body += chunk))
        res.on("end", () => {
          if ((res.statusCode ?? 500) >= 400) return reject(new Error(`tailscale: ${res.statusCode} ${body.trim()}`))
          try {
            resolve(JSON.parse(body))
          } catch (cause) {
            reject(cause)
          }
        })
      },
    )
    req.on("timeout", () => req.destroy(new Error("tailscale did not answer")))
    req.on("error", reject)
    req.end()
  })
}

function appJSON(args: string[]) {
  const cli = trustedAppCLI()
  if (!cli) return Promise.reject(new Error("Tailscale.app not found"))
  return new Promise<any>((resolve, reject) =>
    execFile(cli, args, { timeout: 5000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error && !stdout) return reject(error)
      try {
        resolve(JSON.parse(stdout))
      } catch (cause) {
        reject(cause)
      }
    }),
  )
}

/** Tailscale's own status JSON (the shape of `tailscale status --json`). */
export async function rawStatus(peers: boolean) {
  if (await trustedSocketAsync()) return localAPI(`/localapi/v0/status${peers ? "" : "?peers=false"}`)
  return appJSON(["status", "--json", ...(peers ? [] : ["--peers=false"])])
}

/** Who is on the other end of a Tailscale connection (the shape of `tailscale whois --json`). */
export async function whois(address: string, port?: number) {
  const addr = port ? `${address}:${port}` : address
  if (await trustedSocketAsync()) return localAPI(`/localapi/v0/whois?addr=${encodeURIComponent(addr)}`)
  return appJSON(["whois", "--json", address])
}

/** True when some trusted way to ask Tailscale about peers exists. */
export function available() {
  return trustedSocket() !== undefined || trustedAppCLI() !== undefined
}

export function phonesOf(status: any): Phone[] {
  const self = status?.Self?.UserID
  if (self === undefined || self === 0) return []
  return Object.values<any>(status?.Peer ?? {})
    .filter((peer) => peer?.UserID === self && (peer?.OS === "iOS" || peer?.OS === "ios"))
    .map((peer) => ({ name: String(peer.HostName || peer.DNSName || "iPhone").slice(0, 40), online: !!peer.Online }))
}

export async function status(): Promise<Status> {
  const installed = (await trustedSocketAsync()) ? "daemon" : trustedAppCLI() ? "app" : "none"
  if (installed === "none") return { installed, phones: [], ...(process.platform === "darwin" ? { install: "pkg" as const } : {}) }
  try {
    const raw = await rawStatus(true)
    return {
      installed,
      backend: raw?.BackendState,
      authURL: typeof raw?.AuthURL === "string" && raw.AuthURL.startsWith("https://") ? raw.AuthURL : undefined,
      name: raw?.Self?.HostName,
      phones: phonesOf(raw),
    }
  } catch {
    // The app is installed but not running (or the daemon is starting): nothing answers yet.
    return { installed, backend: "NoState", phones: [] }
  }
}

// ---- setting up ----------------------------------------------------------------------------------------------------

/** Bytes of Tailscale's package, asked only once the owner chose to install. */
export async function installSize(): Promise<number | undefined> {
  try {
    const head = await run("/usr/bin/curl", ["-sIL", "--proto", "=https", "--max-time", "15", PKG_URL], 20_000)
    const sizes = [...head.matchAll(/^content-length:\s*(\d+)/gim)].map((match) => Number(match[1]))
    return sizes.at(-1)
  } catch {
    return undefined
  }
}

/**
 * Downloads Tailscale's package and installs it. The owner already agreed after seeing the size. `onStep` receives short
 * human lines for the dialog. Inside the one privileged step the package is copied to a folder only root can write,
 * checked with Apple's notarization and Tailscale Inc.'s signature, and only then installed.
 */
export async function install(onStep: (line: string) => void, signal?: AbortSignal) {
  if (process.platform !== "darwin") throw new Error("Tailscale setup from LocalCode is for macOS")
  const dir = mkdtempSync(path.join(os.tmpdir(), "localcode-tailscale-"))
  const pkg = path.join(dir, "Tailscale.pkg")
  if (!/^[A-Za-z0-9/._-]+$/.test(pkg)) throw new Error("Unexpected temporary folder")
  try {
    onStep("Downloading Tailscale from tailscale.com…")
    await stream(
      "/usr/bin/curl",
      ["-fsSL", "--proto", "=https", "--tlsv1.2", "-o", pkg, PKG_URL],
      process.env,
      () => {},
      signal,
    )
    onStep("Waiting for your Mac password…")
    // The path is checked above and the script is one argv item, never spliced into AppleScript source.
    const script = [
      "set -e",
      'd=$(/usr/bin/mktemp -d /private/var/tmp/localcode-tailscale.XXXXXX)',
      'trap \'/bin/rm -rf "$d"\' EXIT',
      `/bin/cp '${pkg}' "$d/t.pkg"`,
      '/usr/sbin/chown -R root:wheel "$d"',
      '/bin/chmod 700 "$d"',
      '/usr/sbin/spctl --assess --type install "$d/t.pkg"',
      `/usr/sbin/pkgutil --check-signature "$d/t.pkg" | /usr/bin/grep -qF '1. ${PKG_SIGNER}'`,
      '/usr/sbin/installer -pkg "$d/t.pkg" -target /',
    ].join("\n")
    await run(
      "/usr/bin/osascript",
      [
        "-e",
        "on run argv",
        "-e",
        'do shell script (item 1 of argv) with prompt "LocalCode wants to install Tailscale (signed by Tailscale Inc.) so your iPhone can connect to this Mac." with administrator privileges',
        "-e",
        "end run",
        script,
      ],
      300_000,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
  onStep("Tailscale is installed. Starting it…")
  // macOS may ask once to allow Tailscale's VPN configuration.
  spawn("/usr/bin/open", ["-a", "Tailscale"], { stdio: "ignore" })
}

let connecting: ChildProcess | undefined

/**
 * Brings Tailscale up. When it needs a sign-in, Tailscale publishes the link in its status (authURL), which the dialog
 * shows as a QR code; this call does not wait for the sign-in to finish.
 */
export function connect() {
  if (connecting && connecting.exitCode === null) return
  if (trustedAppCLI() && !trustedSocket()) {
    // The app variant: launching it starts Tailscale (macOS may ask once to allow its VPN configuration).
    spawn("/usr/bin/open", ["-a", "Tailscale"], { stdio: "ignore" })
    return
  }
  // A Homebrew tailscaled: bring it up with its CLI only when that CLI is root-owned too.
  const cli = ["/opt/homebrew/bin/tailscale", "/usr/local/bin/tailscale"].find((candidate) => existsSync(candidate))
  if (!cli || !rootOwnedChain(cli)) return
  connecting = spawn(cli, ["up"], { stdio: "ignore", detached: false })
  connecting.on("exit", () => (connecting = undefined))
}

export function stopConnecting() {
  connecting?.kill()
  connecting = undefined
}

/** Opens a link in the Mac's browser (the sign-in page, for owners who prefer that to scanning). */
export function open(url: string) {
  if (!/^https:\/\/[a-z0-9.-]+\.(tailscale\.com|apple\.com)\//i.test(url)) return
  spawn("/usr/bin/open", [url], { stdio: "ignore" })
}

function run(file: string, args: string[], timeout: number) {
  return new Promise<string>((resolve, reject) =>
    execFile(file, args, { timeout, maxBuffer: 16 * 1024 * 1024 }, (error, stdout, stderr) =>
      error ? reject(new Error(String(stderr || error.message).trim().split("\n").at(-1))) : resolve(stdout),
    ),
  )
}

function stream(
  file: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  onLine: (line: string) => void,
  signal?: AbortSignal,
) {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(file, args, { env, stdio: ["ignore", "pipe", "pipe"] })
    const abort = () => child.kill()
    signal?.addEventListener("abort", abort, { once: true })
    let tail = ""
    const feed = (chunk: Buffer) => {
      const text = tail + chunk.toString()
      const lines = text.split(/\r?\n|\r/)
      tail = lines.pop() ?? ""
      for (const line of lines) if (line.trim()) onLine(line)
    }
    child.stdout.on("data", feed)
    child.stderr.on("data", feed)
    child.on("error", reject)
    child.on("exit", (code) => {
      signal?.removeEventListener("abort", abort)
      if (code === 0) resolve()
      else reject(new Error(signal?.aborted ? "Cancelled" : `The download stopped (exit ${code})`))
    })
  })
}
