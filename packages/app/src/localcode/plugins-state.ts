// Computer use on the phone, as in the Mac's plugins screen: what state it is in, and the next step in plain words.

export type Plugin = {
  key: string
  name: string
  summary: string
  installed: boolean
  enabled?: boolean
  ours?: boolean
  download_mb?: number
  permissions?: { accessibility: boolean | null; screen_recording: boolean | null } | null
  /** Who is signed in at the Mac's screen: computer use only works in "self". */
  session?: "self" | "other" | "none" | "unknown"
  detail?: string
  busy?: boolean
  phase?: string
  progress?: string
  error?: string
}

export type PluginView = {
  state: "busy" | "not-installed" | "off" | "no-session" | "needs-permission" | "ready"
  text: string
}

/** The permissions still off, by their System Settings names (null means "could not tell", so it counts as off). */
export function missingPermissions(p: Plugin) {
  if (!p.permissions) return []
  return [
    p.permissions.accessibility === true ? "" : "Accessibility",
    p.permissions.screen_recording === true ? "" : "Screen Recording",
  ].filter(Boolean)
}

export function pluginView(p: Plugin): PluginView {
  if (p.busy)
    return { state: "busy", text: p.progress || (p.phase === "remove" ? "Removing…" : "Installing…") }
  if (!p.installed)
    return {
      state: "not-installed",
      text: `Not installed. Installing downloads ${p.download_mb ?? "?"} MB from GitHub (Cua Driver, MIT) and adds it to Applications on your Mac.`,
    }
  if (!p.enabled) return { state: "off", text: "Installed and off. The agent cannot use your Mac's apps." }
  if (p.session === "none" || p.session === "other") return { state: "no-session", text: p.detail ?? "" }
  const missing = missingPermissions(p)
  if (missing.length)
    return {
      state: "needs-permission",
      text: `On, but macOS has not allowed it yet: it needs ${missing.join(" and ")}. Someone at the Mac turns ${missing.length === 1 ? "it" : "them"} on in System Settings, Privacy & Security. Open the guide to show the switches on the Mac's screen.`,
    }
  return { state: "ready", text: "On. It asks before every click or keystroke." }
}
