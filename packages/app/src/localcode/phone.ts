// Is this page the phone, reached through the Mac's /remote proxy, and can it still reach the Mac?
//
// The proxy answers /localcode/current itself (never forwarded), so a JSON answer there means "on the phone". On the
// Mac's own web page the same path is the app's HTML. Detected while the page is loading (the Mac answered it a moment
// ago), so the chat can say "your Mac is offline" later, when nothing answers any more.
import { createSignal } from "solid-js"

const [phone, setPhone] = createSignal(false)
let found: Promise<boolean> | undefined

/** True once this page is known to be the phone app behind the Mac's proxy. */
export const onPhone = phone

/** Checks once (again after a failure) whether this page is the phone app behind the Mac's proxy. */
export function detectPhone(fetcher: typeof fetch = fetch): Promise<boolean> {
  if (phone()) return Promise.resolve(true)
  found ??= fetcher("/localcode/current", { credentials: "same-origin", cache: "no-store" })
    .then((res) => (res.ok && /json/.test(res.headers.get("content-type") ?? "") ? res.json() : undefined))
    .then((body) => {
      const yes = !!body && typeof body === "object" && "sessionID" in body
      if (yes) setPhone(true)
      else found = undefined
      return yes
    })
    .catch(() => {
      found = undefined
      return false
    })
  return found
}

/**
 * Whether the Mac answered at all within `timeout` ms. Any HTTP answer counts (even a refusal: the Mac is there); only
 * no answer (the Mac asleep or off Tailscale, LocalCode quit, sharing stopped) is "offline".
 */
export function reachMac(fetcher: typeof fetch = fetch, timeout = 5000): Promise<boolean> {
  return fetcher("/localcode/current", {
    credentials: "same-origin",
    cache: "no-store",
    signal: AbortSignal.timeout(timeout),
  }).then(
    () => true,
    () => false,
  )
}

/** Test hook: forget what was detected. */
export function resetPhone() {
  setPhone(false)
  found = undefined
}
