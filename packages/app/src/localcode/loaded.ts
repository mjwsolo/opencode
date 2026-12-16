// The model the Mac has loaded right now, as LocalCode's model manager reports it (/localcode/status), and the rule
// that makes the composer follow it. LocalCode runs one model at a time: a switch from the phone's model sheet, from
// the Mac or from another window restarts the one model server with another file. The runtime keeps every alias it
// has served in its model list (so an old session still resolves), which means an old alias never drops out of the
// list by itself; without this the composer kept showing and sending the model from before the switch.
import { createSignal } from "solid-js"

export const LOCALCODE_PROVIDER = "localcode"

type Key = { providerID: string; modelID: string }
type Status = { state?: string; current?: string | null } | undefined

const [loaded, setLoaded] = createSignal<string>()

/** The alias the Mac serves now, undefined until a status read says so (or when nothing is loaded). */
export const loadedModel = loaded

/**
 * The loaded alias a status answer means, or what was known before while it cannot tell: during a load or a download
 * the old model is still what answers, and a failed read says nothing.
 */
export function loadedFrom(st: Status, previous: string | undefined): string | undefined {
  if (!st) return previous
  if (st.state === "ready") return st.current || undefined
  if (st.state === "loading" || st.state === "downloading") return previous
  // Idle, stopped or failed: nothing answers.
  return undefined
}

/** Every status read on the phone goes through here, so all screens agree on the loaded model. */
export function noteStatus(st: Status) {
  setLoaded((previous) => loadedFrom(st, previous))
}

/**
 * The model to show and send. A LocalCode model other than the loaded one (the model before a switch, or a dangling
 * id the list no longer offers) becomes the loaded model once the list offers it; a choice from another provider is
 * the user's and is kept.
 */
export function followLoaded<T extends Key>(
  picked: T | undefined,
  alias: string | undefined,
  listed: (key: Key) => boolean,
): T | Key | undefined {
  if (!alias) return picked
  const current = { providerID: LOCALCODE_PROVIDER, modelID: alias }
  if (!listed(current)) return picked
  if (!picked) return current
  if (picked.providerID !== LOCALCODE_PROVIDER) return picked
  return picked.modelID === alias ? picked : current
}

/** True while the loaded model is known but the model list in this page does not offer it yet. */
export function catalogBehind(alias: string | undefined, listed: (key: Key) => boolean) {
  return !!alias && !listed({ providerID: LOCALCODE_PROVIDER, modelID: alias })
}
