/** Pure helpers for the /bench dialogs: progress, time and comparison text. */

export function formatElapsed(seconds: number) {
  const s = Math.max(0, Math.floor(seconds))
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`
}

export function progressBar(step: number, total: number, width = 24) {
  const done = total > 0 ? Math.min(width, Math.round((Math.max(0, step) / total) * width)) : 0
  return "█".repeat(done) + "░".repeat(width - done)
}

/** Seconds left, judged from the steps done so far; undefined until one step has finished. */
export function estimateRemaining(step: number, total: number, elapsed: number) {
  if (step < 1 || total <= step || elapsed <= 0) return undefined
  return Math.round((elapsed / step) * (total - step))
}

export function stepLine(step: number, total: number) {
  return total > 0 ? `step ${Math.min(total, step + 1)} of ${total}` : "starting"
}

export function remainingText(seconds: number | undefined) {
  if (seconds === undefined) return "estimating"
  if (seconds < 10) return "a few seconds left"
  return `about ${formatElapsed(seconds)} left`
}

export function formatDelta(pct: number | null | undefined) {
  if (pct == null) return "-"
  return `${pct > 0 ? "+" : ""}${pct}%`
}

export type Delta = { gen_pct: number | null; prefill_pct: number | null; ttft_pct: number | null }
export type HistoryRun = {
  id: string
  date: string
  version: string
  model: string
  /** The /models name ("Qwen 4 35B-A3B (Q4)"); older supervisors send none. */
  label?: string
  display: string
  quant: string
  machine: string
  ttft_s: number | null
  prefill_1k: number | null
  prefill_8k: number | null
  gen_1k: number | null
  gen_8k: number | null
  peak_memory_mb: number | null
  warnings: string[]
  throttled: boolean
  on_battery: boolean
}
export type CompareRow = HistoryRun & { relation: string; delta: Delta; mismatch: string[] }

const n = (v: number | null | undefined, d: number) => (v == null ? "-" : v.toFixed(d))

/** One short line per saved run: "vs Qwen-Q4 (previous): gen +10%, prompt -3%  (LocalCode 0.5.41)". */
export function compareLine(r: CompareRow) {
  const name = r.label ?? r.model
  const label = r.relation === "previous run" ? `${name} (previous)` : name
  const parts = (
    [
      ["gen", r.delta.gen_pct],
      ["prompt", r.delta.prefill_pct],
      ["first token", r.delta.ttft_pct],
    ] as const
  )
    .filter(([, v]) => v != null)
    .map(([k, v]) => `${k} ${formatDelta(v)}`)
  const flag = r.mismatch.length ? `  (${r.mismatch.join(", ")})` : ""
  return `vs ${label}: ${parts.join(", ") || "no shared numbers"}${flag}`
}

export function historyLine(r: HistoryRun) {
  const when = r.date.slice(0, 16).replace("T", " ")
  const flags = [r.throttled ? "[throttled]" : "", r.on_battery ? "[battery]" : ""].filter(Boolean).join(" ")
  return `${when}${flags ? " " + flags : ""}  ${r.label ?? r.model}  gen ${n(r.gen_1k, 1)}/${n(r.gen_8k, 1)}  prompt ${n(r.prefill_1k, 0)}/${n(r.prefill_8k, 0)}  first ${n(r.ttft_s, 2)} s  ${r.peak_memory_mb ? (r.peak_memory_mb / 1024).toFixed(1) + " GB" : "-"}`
}

export function sortHistory(runs: HistoryRun[], by: "date" | "gen") {
  return [...runs].sort((a, b) => (by === "gen" ? (b.gen_1k ?? 0) - (a.gen_1k ?? 0) : b.date.localeCompare(a.date)))
}

/** Chat is held while a benchmark runs: it would skew the numbers and compete for the GPU. */
export const benchBlocksChat = (st: { bench_running?: boolean } | undefined) => !!st?.bench_running
export const BENCH_BLOCK_NOTE = "Benchmark running (esc in /bench to cancel)"

const EIGHTHS = ["", "▏", "▎", "▍", "▌", "▋", "▊", "▉"]

/** A horizontal bar `width` cells long at full scale, drawn in eighths of a cell. */
export function bar(value: number, max: number, width: number) {
  if (!(max > 0) || !(value > 0)) return ""
  const eighths = Math.round((Math.min(value, max) / max) * width * 8)
  return "█".repeat(Math.floor(eighths / 8)) + EIGHTHS[eighths % 8]
}

export type ChartRow = { label: string; value: number | null | undefined; current?: boolean }

/** Label, bar and value per row, scaled to the largest value; rows without a value are dropped. */
/** Labels without the part they all share (e.g. two quants of one model show only the quant), cut at a "-". */
export function distinctLabels(labels: string[]) {
  if (labels.length < 2) return labels
  let prefix = labels[0]
  for (const l of labels) while (!l.startsWith(prefix)) prefix = prefix.slice(0, -1)
  const cut = prefix.lastIndexOf("-") + 1
  if (cut <= 0) return labels
  return labels.map((l) => l.slice(cut) || l)
}

export function chartLines(rows: ChartRow[], width = 16, digits = 1) {
  const shown = rows.filter((r): r is ChartRow & { value: number } => r.value != null && r.value > 0)
  const max = Math.max(0, ...shown.map((r) => r.value))
  // One line per row inside the dialog: label, bar and number together.
  const labels = distinctLabels(shown.map((r) => r.label))
  const labelWidth = Math.min(22, Math.max(0, ...labels.map((l) => l.length)))
  const cut = (l: string) => (l.length > labelWidth ? l.slice(0, labelWidth - 1) + "…" : l)
  return shown.map((r, i) => ({
    current: !!r.current,
    text: `${cut(labels[i]).padEnd(labelWidth)}  ${bar(r.value, max, width).padEnd(width)}  ${r.value.toFixed(digits)}`,
  }))
}
