// Phone access, provided by the host process that owns the TUI's server (see cli services/remote-access.ts, which
// documents the security model). The TUI only drives it: /remote starts sharing, shows the link, signs devices out,
// allows signed-out devices again and stops. There is no pairing: devices of this Mac's Tailscale account just open it.

export type RemoteAddress = {
  readonly kind: "tailscale"
  readonly host: string
}

export type RemoteDevice = {
  readonly id: string
  readonly name: string
  readonly created: number
  readonly lastSeen: number
}

export type RemoteSignedOut = {
  readonly node: string
  readonly name: string
  readonly at: number
}

export type RemoteState = {
  readonly port: number
  readonly addresses: ReadonlyArray<RemoteAddress>
  readonly devices: ReadonlyArray<RemoteDevice>
  readonly signedOut: ReadonlyArray<RemoteSignedOut>
  readonly problem?: "no-tailscale" | "no-tailscale-cli" | "network-overlap"
}

export type RemoteTailscale = {
  readonly installed: "daemon" | "app" | "none"
  readonly backend?: string
  readonly authURL?: string
  readonly name?: string
  readonly phones: ReadonlyArray<{ readonly name: string; readonly online: boolean }>
  readonly install?: "pkg"
}

export type RemoteHost = {
  /** Tailscale setup, so /remote can install and sign in without the owner leaving LocalCode. */
  readonly tailscale: {
    readonly status: () => Promise<RemoteTailscale>
    readonly installSize: () => Promise<number | undefined>
    readonly install: (onStep: (line: string) => void, signal?: AbortSignal) => Promise<void>
    readonly connect: () => void
    readonly open: (url: string) => void
    readonly iphoneAppURL: string
  }
  readonly state: () => RemoteState | undefined
  readonly start: () => Promise<RemoteState>
  /** Signs out one device until it is allowed again. False when unknown or the sign-out could not be saved. */
  readonly signOut: (id: string) => boolean
  /** Lets a signed-out device in again. False when that could not be saved. */
  readonly allow: (node: string) => boolean
  /** False when the sign-out could not be saved, so another LocalCode window may still accept those devices. */
  readonly revoke: () => boolean
  readonly stop: () => Promise<void>
  readonly onChange: (listener: () => void) => () => void
  /** Tells the phone which chat is open here, so it lands in the same one. */
  readonly setCurrentSession: (sessionID: string | undefined) => void
}

let host: RemoteHost | undefined

export function setRemoteHost(next: RemoteHost | undefined) {
  host = next
}

export function remoteHost() {
  return host
}

export function remoteURL(address: RemoteAddress, port: number) {
  return `http://${address.host}:${port}`
}

/**
 * "Continue on phone": a link that opens one chat on the phone. The proxy answers it with the web app's own URL for that
 * chat (built from the address the phone used), signing a new owner device in on the way, so the link lands on the
 * chat even on a first visit. Undefined for an ID the proxy would not accept.
 */
export function phoneChatLink(address: RemoteAddress, port: number, sessionID: string) {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionID)) return undefined
  return `${remoteURL(address, port)}/localcode/open/${sessionID}`
}
