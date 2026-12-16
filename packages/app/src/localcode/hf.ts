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

/** The tag at the end of a result row, as on the Mac: results keep Hugging Face's relevance order. */
export function hfTag(status: HfStatus) {
  return status === "blocked" ? "Unsupported" : status === "verified" ? "Verified" : ""
}

/** The result row's second line, as on the Mac: size class and downloads. */
export function hfDescription(r: HfResult) {
  return [r.params, r.downloads ? "↓ " + countLabel(r.downloads) : ""].filter(Boolean).join(" · ")
}

/** Several repos share a model name (the maker's own, bartowski's, ...), so community rows name the repo. */
export function hfRowName(r: HfResult) {
  return r.status === "verified" ? r.display_name : r.repo.replace(/[-_]GGUF$/i, "")
}
