// Phone access, provided by the host process that owns the TUI's server (see cli services/remote-access.ts, which
// documents the security model). The TUI only drives it: /remote starts sharing, shows the pairing code, approves or
// denies devices, signs them out and stops.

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

export type RemotePairingRequest = {
  readonly id: string
  readonly name: string
  readonly address: string
}

export type RemoteState = {
  readonly port: number
  readonly addresses: ReadonlyArray<RemoteAddress>
  readonly devices: ReadonlyArray<RemoteDevice>
  readonly requests: ReadonlyArray<RemotePairingRequest>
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
  readonly pair: () => { code: string; expiresIn: number }
  /** Approves the waiting request whose phone shows these six digits. */
  readonly approve: (digits: string) => "approved" | "wrong" | "denied"
  /** Ends the current pairing code (called when /remote closes). */
  readonly cancelPairing: () => void
  readonly deny: (id: string) => void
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
