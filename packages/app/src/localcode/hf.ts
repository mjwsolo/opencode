// Hugging Face search on the phone, as on the Mac (/models > Search Hugging Face): plain helpers for the rows.

export type HfStatus = "verified" | "community" | "blocked"

/** One row of the supervisor's GET /hf/search answer. `key` is what /quants and /select take. */
export type HfResult = {
  repo: string
  key: string
  display_name: string
  status: HfStatus
  reason?: string
  downloads: number
  params?: string
  architecture?: string
}

/** Downloads as people say them: 1.2M, 34K, 512. */
export function countLabel(n: number) {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n >= 10_000_000 ? 0 : 1)}M`
  if (n >= 1_000) return `${Math.round(n / 1_000)}K`
  return String(n)
}

/** Section of a search result: catalog models first, then ones that should run, then the rest. */
export function hfCategory(status: HfStatus) {
  return status === "verified" ? "In LocalCode's list" : status === "community" ? "Community, not verified" : "Will not run here"
}

const order: Record<HfStatus, number> = { verified: 0, community: 1, blocked: 2 }

/** Results in sections (verified, community, blocked), keeping Hugging Face's relevance order inside each. */
export function hfSections(results: readonly HfResult[]) {
  const sections: { title: string; results: HfResult[] }[] = []
  for (const r of [...results].sort((a, b) => (order[a.status] ?? 2) - (order[b.status] ?? 2))) {
    const title = hfCategory(r.status)
    const last = sections[sections.length - 1]
    if (last?.title === title) last.results.push(r)
    else sections.push({ title, results: [r] })
  }
  return sections
}

/** Several repos share a model name (the maker's own, bartowski's, ...), so community rows name the repo. */
export function hfRowName(r: HfResult) {
  return r.status === "verified" ? r.display_name : r.repo.replace(/[-_]GGUF$/i, "")
}
