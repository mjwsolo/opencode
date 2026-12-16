// Settings > Thinking on the phone, as on the Mac (packages/tui/src/util/thinking-level.ts): one scale in Settings,
// and each model uses its nearest level. The setting lives in the Mac's settings file, so both screens agree.
import { createSignal } from "solid-js"

export const THINKING_SETTING = ["off", "low", "medium", "high", "max"] as const
export type ThinkingSetting = (typeof THINKING_SETTING)[number]
export const THINKING_LABELS: Record<ThinkingSetting, string> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  max: "Highest",
}

/** Every level name a model may offer, ascending (chat templates' own effort names and budget levels). */
const RANK = ["minimal", "low", "medium", "high", "xhigh", "max"]

/**
 * The model's level for a Settings value: off is no level (the model's default, thinking off); max is the model's
 * highest; anything else is the model's lowest level at or above it, else its highest. Models from before thinking
 * levels offer only "none" and "thinking": off is "none" there and every other value "thinking".
 */
export function thinkingLevel(setting: string | undefined, levels: readonly string[]): string | undefined {
  const value = setting === "on" ? "medium" : (setting ?? "off")
  if (levels.includes("thinking") && levels.includes("none")) return value === "off" ? "none" : "thinking"
  if (value === "off" || levels.length === 0) return undefined
  if (value === "max") return levels[levels.length - 1]
  if (levels.includes(value)) return value
  const want = RANK.indexOf(value)
  return levels.find((level) => RANK.indexOf(level) >= want) ?? levels[levels.length - 1]
}

/** True when the variant is thinking: a level, not the default and not the old "none". */
export const isThinking = (variant: string | undefined) => !!variant && variant !== "none" && variant !== "default"

// The Mac's setting as last read or changed on this phone; undefined until it is read.
const [setting, setSetting] = createSignal<ThinkingSetting>()
export { setting as thinkingSetting, setSetting as setThinkingSetting }

// The setting and model list a level was last applied for, so a level picked by hand in the composer stays until
// the setting changes or another model loads, as on the Mac (and not every time a composer mounts).
let applied = ""
/** The level to apply now, or null when nothing changed since the last time. */
export function levelToApply(value: string | undefined, model: string, levels: readonly string[]) {
  if (!value || !levels.length) return null
  const key = `${value}|${model}|${levels.join(",")}`
  if (key === applied) return null
  applied = key
  return { level: thinkingLevel(value, levels) }
}
