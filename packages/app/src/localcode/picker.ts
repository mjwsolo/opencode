// The phone's model list in the Mac picker's structure (packages/tui/src/component/dialog-localcode-model.tsx after
// patches/ui): "On this Mac", then "Available" (LocalCode's supported models), then "Community", then "Manage" with
// Search Hugging Face. Same headings, same order, same row wording.

export type PickerGroup = {
  key: string
  display_name: string
  current: boolean
  recommended: boolean
  installed_count?: number
  downloading?: boolean
  /** An unfinished download of this model that is not running (stopped, failed, or waiting to resume). */
  paused?: boolean
  pct?: number | null
  vision?: "none" | "ready" | "download" | "included"
  vision_size_gb?: number
  community?: boolean
  /** From /catalog: "official" (LocalCode's supported list) or "community" (curated picks and local community files). */
  section?: "official" | "community" | string
}

export const SECTIONS = ["On this Mac", "Available", "Community"] as const
export type Section = (typeof SECTIONS)[number]

export const onDisk = (g: PickerGroup) => !!(g.installed_count || g.current)
const communityRank = (g: PickerGroup) => (g.section === "community" || (!g.section && g.community) ? 1 : 0)

export function groupSection(g: PickerGroup): Section {
  return onDisk(g) ? "On this Mac" : communityRank(g) ? "Community" : "Available"
}

const pctLabel = (pct: number | null | undefined) => (pct != null ? `${Math.round(pct)}%` : "…")

/** A download the user started that has not finished (/status and /catalog "downloads"): it survives a restart. */
export type PendingDownload = {
  key: string
  filename: string
  model: string
  display_name: string
  state: "downloading" | "paused" | string
  running?: boolean
  offline?: boolean
  pct?: number | null
  size_gb?: number | null
  left_gb?: number | null
  eta_s?: number | null
  detail?: string
}

export const OFFLINE =
  "Download paused: no internet. It resumes when the Mac is back online."

/** One line for an unfinished download: "Downloading 30% · 3.9 GB left", "Paused at 30%", or why it waits. */
export function downloadLine(d: PendingDownload) {
  if (d.offline) return d.detail || OFFLINE
  if (d.state === "downloading")
    return `Downloading ${pctLabel(d.pct)}${d.left_gb != null ? ` · ${d.left_gb.toFixed(1)} GB left` : ""}`
  return d.pct != null ? `Paused at ${Math.round(d.pct)}%` : "Paused"
}

/** The row's second line, as the Mac writes it: progress or (current), images, Recommended, Community on disk. */
export function groupState(g: PickerGroup) {
  return [
    g.downloading ? "↓ " + pctLabel(g.pct) : g.paused ? `Paused at ${pctLabel(g.pct)}` : g.current ? "(current)" : "",
    g.vision === "download"
      ? "Images +" + (g.vision_size_gb ?? 0).toFixed(1) + " GB"
      : g.vision === "included" || g.vision === "ready"
        ? "Images"
        : "",
    g.recommended ? "Recommended" : "",
    g.community && onDisk(g) ? "Community" : "",
  ]
    .filter(Boolean)
    .join(" · ")
}

/** Groups in sections, in the Mac's order: on disk first, supported before community; the catalog's order inside. */
export function pickerSections<G extends PickerGroup>(groups: readonly G[]) {
  const sorted = [...groups].sort((a, b) => Number(onDisk(b)) - Number(onDisk(a)) || communityRank(a) - communityRank(b))
  return SECTIONS.map((title) => ({ title, groups: sorted.filter((g) => groupSection(g) === title) })).filter(
    (s) => s.groups.length,
  )
}
