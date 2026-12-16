export * as LiveView from "./live-view"

import { execFile } from "node:child_process"
import { existsSync } from "node:fs"
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises"
import path from "node:path"

// Live view: the phone watches the Mac's screen, read-only. Frames come from Computer use's driver (Cua Driver),
// which already holds the Screen Recording permission: LocalCode's own UI process runs under launchd with its own
// privacy identity, and /usr/sbin/screencapture from it would need the owner to grant that identity Screen Recording
// separately (and again whenever the binary changes). One capture at a time, at most five a second for every phone
// together; each frame is written to a private folder in the run directory and deleted as soon as it is read.

export const DRIVER = "/Applications/CuaDriver.app/Contents/MacOS/cua-driver"
/** Long edge of a frame, in pixels: enough to read a window on a phone, small enough for a few frames a second. */
export const MAX_DIMENSION = 1280
export const JPEG_QUALITY = 60
/** The fastest the Mac captures, for every phone together: five frames a second. */
export const MIN_INTERVAL_MS = 200
const CAPTURE_TIMEOUT_MS = 8_000

export const OFF = "Live view is an experimental feature. Turn on Experimental features in Settings."
export const NOT_INSTALLED = "Live view uses Computer use. Install it in /plugins on the Mac."
export const NOT_RUNNING = "Computer use is not running on the Mac. Turn it on in /plugins."
export const NO_PERMISSION =
  "Screen Recording permission is off for Computer use. Turn it on in System Settings > Privacy & Security on the Mac."
export const FAILED = "The Mac's screen could not be captured. Its display may be asleep."

export type Frame = { readonly jpeg: Buffer } | { readonly error: string }

/** The plain-English reason a capture failed, from the driver's own output. */
export function captureError(output: string) {
  if (/daemon is not running|not running on/i.test(output)) return NOT_RUNNING
  if (/screen ?recording|permission|not authori[sz]ed|tcc/i.test(output)) return NO_PERMISSION
  return FAILED
}

// LocalCode's own tokens never reach another program, as Computer use's MCP server does (addons.driver_env).
const SECRET = /TOKEN|KEY|SECRET|PASSWORD|CREDENTIAL|AUTH/
export function driverEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [name, value] of Object.entries(env)) {
    const upper = name.toUpperCase()
    if ((upper.startsWith("LOCALCODE_") || upper.startsWith("OPENCODE_")) && SECRET.test(upper)) continue
    out[name] = value
  }
  return { ...out, CUA_DRIVER_RS_TELEMETRY_ENABLED: "false", DO_NOT_TRACK: "1", CUA_DRIVER_RS_UPDATE_CHECK: "false" }
}

const run = (file: string, args: string[], env?: NodeJS.ProcessEnv) =>
  new Promise<{ ok: boolean; output: string }>((resolve) =>
    execFile(file, args, { timeout: CAPTURE_TIMEOUT_MS, env, maxBuffer: 1024 * 1024 }, (error, stdout, stderr) =>
      resolve({ ok: !error, output: `${stdout ?? ""}\n${stderr ?? ""}` }),
    ),
  )

const isJpeg = (bytes: Buffer) => bytes.length > 2 && bytes[0] === 0xff && bytes[1] === 0xd8

// Drivers that write the JPEG themselves, by path. A driver that refused the options is asked the old way from then on.
const legacyDrivers = new Set<string>()

/**
 * One frame of the whole main display, through the driver, as a JPEG. The driver writes the JPEG itself and skips the
 * accessibility walk (one process per frame, no PNG round trip through sips); an older driver that does not know those
 * options gets the old request: a PNG, converted with sips. All file work is asynchronous: this runs in the process that
 * also renders the TUI and proxies the phone's event stream.
 */
export async function capture(input: { readonly runDir: string; readonly driver?: string }): Promise<Frame> {
  const driver = input.driver ?? DRIVER
  if (!existsSync(driver)) return { error: NOT_INSTALLED }
  await mkdir(input.runDir, { recursive: true, mode: 0o700 })
  // A folder only this user can open, so the frame is private from the moment the driver writes it.
  const dir = await mkdtemp(path.join(input.runDir, "live-"))
  try {
    if (!legacyDrivers.has(driver)) {
      const jpeg = path.join(dir, "frame.jpg")
      const shot = await run(
        driver,
        [
          "call",
          "get_desktop_state",
          JSON.stringify({
            max_image_dimension: MAX_DIMENSION,
            screenshot_out_file: jpeg,
            screenshot_format: "jpeg",
            screenshot_quality: JPEG_QUALITY,
            include_accessibility_tree: false,
            // Its own session label, so the agent's screenshots keep their own coordinate mapping.
            session: "localcode-live-view",
          }),
        ],
        driverEnv(process.env),
      )
      const bytes = shot.ok ? await readFile(jpeg).catch(() => undefined) : undefined
      if (bytes && isJpeg(bytes)) return { jpeg: bytes }
      const reason = captureError(shot.output)
      // Not running, or no permission: the same with any options, so say so rather than retry.
      if (reason !== FAILED) return { error: reason }
      legacyDrivers.add(driver)
    }
    const png = path.join(dir, "frame.png")
    const jpeg = path.join(dir, "frame.jpg")
    const shot = await run(
      driver,
      [
        "call",
        "get_desktop_state",
        JSON.stringify({ max_image_dimension: MAX_DIMENSION, screenshot_out_file: png, session: "localcode-live-view" }),
      ],
      driverEnv(process.env),
    )
    if (!shot.ok || !existsSync(png)) return { error: captureError(shot.output) }
    const convert = await run("/usr/bin/sips", [
      "-s",
      "format",
      "jpeg",
      "-s",
      "formatOptions",
      String(JPEG_QUALITY),
      png,
      "--out",
      jpeg,
    ])
    const bytes = convert.ok ? await readFile(jpeg).catch(() => undefined) : undefined
    return bytes ? { jpeg: bytes } : { error: FAILED }
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Frames for every phone at once: requests while a capture runs share it, and one younger than `minIntervalMs` is
 * served again instead of capturing anew.
 */
export function frames(input: {
  readonly capture: () => Promise<Frame>
  readonly now?: () => number
  readonly minIntervalMs?: number
}) {
  const now = input.now ?? Date.now
  const interval = input.minIntervalMs ?? MIN_INTERVAL_MS
  let pending: Promise<Frame> | undefined
  let last: { at: number; frame: Frame } | undefined
  return () => {
    if (pending) return pending
    if (last && now() - last.at < interval) return Promise.resolve(last.frame)
    const started = now()
    pending = input
      .capture()
      .catch((): Frame => ({ error: FAILED }))
      .then((frame) => {
        last = { at: started, frame }
        return frame
      })
      .finally(() => {
        pending = undefined
      })
    return pending
  }
}
