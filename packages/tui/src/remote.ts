// Phone access, provided by the host process that owns the TUI's server (see cli services/remote-access.ts, which
// documents the security model). The TUI only drives it: /remote starts sharing, pairs devices, revokes, stops.

export type RemoteAddress = {
  readonly kind: "tailscale" | "lan" | "bonjour"
  readonly host: string
}

export type RemoteDevice = {
  readonly id: string
  readonly name: string
  readonly created: number
  readonly via: "tailscale" | "lan"
}

export type RemoteState = {
  readonly port: number
  readonly lan: boolean
  readonly addresses: ReadonlyArray<RemoteAddress>
  readonly devices: ReadonlyArray<RemoteDevice>
}

export type RemoteHost = {
  readonly state: () => RemoteState | undefined
  readonly start: (options: { lan: boolean }) => Promise<RemoteState>
  readonly pair: () => { code: string; expiresIn: number }
  readonly revoke: (id?: string) => void
  readonly stop: () => Promise<void>
  readonly onPaired: (listener: (device: RemoteDevice) => void) => () => void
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
