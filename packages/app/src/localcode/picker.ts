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

/** The row's second line, as the Mac writes it: progress or (current), images, Recommended, Community on disk. */
export function groupState(g: PickerGroup) {
  return [
    g.downloading ? "↓ " + pctLabel(g.pct) : g.current ? "(current)" : "",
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
