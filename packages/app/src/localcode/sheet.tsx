// LocalCode on the phone: the model this Mac runs, other versions to switch to or download, image support and
// benchmarks. It talks to LocalCode's model manager through the /remote proxy's /localcode/ routes, which forward a
// fixed list of actions and add the Mac-side credential; nothing here can change the Mac's settings, MCP servers or
// permissions. Every download shows its size and waits for a tap before it starts.
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { load } from "./load"
import { hfDescription, hfRowName, hfTag, type HfResult } from "./hf"
import { groupState, pickerSections, type PendingDownload } from "./picker"
import { DownloadsList } from "./downloads"
import type { ThinkingSetting } from "./thinking"
import { friendlyError, httpError, UNREACHABLE } from "./errors"
import { statusPoller, type PolledStatus, type Watcher } from "./status-poll"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createEffect, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js"
import type { ModelSelection } from "@/providers/models/selection"

type Status = {
  state: "idle" | "downloading" | "loading" | "ready" | "error" | "stopped"
  current?: string | null
  model?: string
  detail?: string
  pct?: number | null
  vision?: boolean
  vision_available?: boolean
  vision_size_gb?: number
  bench_running?: boolean
  download?: {
    model: string
    state: string
    pct?: number | null
    size_gb?: number
    eta_s?: number | null
    detail?: string
  } | null
  /** Every download started on the Mac that has not finished, running or paused (newer LocalCode only). */
  downloads?: PendingDownload[]
}
type Group = {
  key: string
  display_name: string
  maker: string
  current: boolean
  loaded?: boolean
  installed_count?: number
  downloading?: boolean
  paused?: boolean
  pct?: number | null
  vision?: "none" | "ready" | "download" | "included"
  vision_size_gb?: number
  recommended: boolean
  hf_repo?: string
  /** A Hugging Face repo outside LocalCode's list: it runs, but is not verified. */
  community?: boolean
  /** "official" (LocalCode's supported list) or "community" (curated picks and community files on disk). */
  section?: string
}
type Quant = {
  filename: string
  alias: string
  label: string
  size_gb: number
  fit: string
  recommended: boolean
  comfortable?: boolean
  free_gb?: number
  downloaded: boolean
  current: boolean
  loaded?: boolean
  downloading?: boolean
  pct?: number | null
  /** Why this file cannot run here (a community repo's only file, for example). */
  unsupported?: string
}
type BenchSize = { ttft_s: number | null; prefill_tps: number | null; gen_tps: number | null }
type BenchStatus = {
  state: string
  progress?: string
  error?: string
  report?: { model: string; sizes: Record<string, BenchSize>; peak_memory_mb: number | null; warnings: string[] }
}
type HistoryRun = {
  id: string
  date: string
  model: string
  display: string
  quant: string
  version: string
  ttft_s: number | null
  prefill_1k: number | null
  prefill_8k: number | null
  gen_1k: number | null
  gen_8k: number | null
  peak_memory_mb: number | null
  on_battery: boolean
  throttled: boolean
  warnings: string[]
}

// Every failure reads as what happened and what to do (errors.ts): a lost connection, a Mac that is restarting, or
// the model manager's own reason.
async function call<T>(path: string, init?: RequestInit): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/localcode${path}`, { credentials: "same-origin", cache: "no-store", ...init })
  } catch {
    throw new Error(UNREACHABLE)
  }
  const data = (await res.json().catch(() => undefined)) as (T & { error?: string }) | undefined
  if (!res.ok && !data?.error) throw new Error(httpError(res.status))
  if (data === undefined) throw new Error(httpError(res.status))
  if (!res.ok || (init?.method === "POST" && data.error)) throw new Error(friendlyError(data.error))
  return data
}

const get = <T,>(path: string) => call<T>(path)

/**
 * /status through the page's one status reader (status-poll.ts), which notes the loaded model every screen follows
 * (loaded.ts). Fresh: an answer from before an action this screen just took is not used.
 */
const readStatus = (fresh = false) => statusPoller.refresh({ fresh }) as Promise<Status>

const post = <T,>(path: string, body: unknown = {}) =>
  call<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })

let available: Promise<boolean> | undefined
/** True when this page runs behind /remote with LocalCode's model manager reachable. Asked once per page load. */
export function localcodeAvailable() {
  available ??= readStatus().then(
    () => true,
    () => false,
  )
  return available
}

let pickerShown = false
/**
 * True once per page load when the Mac has no model to talk to (nothing loaded, or the last one stopped), so the page
 * opens the model list straight away instead of leaving the owner at a chat that cannot answer.
 */
export async function shouldOpenPicker() {
  if (pickerShown || !(await localcodeAvailable())) return false
  const st = await readStatus().catch(() => undefined)
  if (!st || st.bench_running) return false
  if (st.state !== "idle" && st.state !== "error") return false
  pickerShown = true
  return true
}

const gb = (value: number | null | undefined, digits = 1) => (value == null ? "-" : `${value.toFixed(digits)} GB`)
const num = (value: number | null | undefined, digits: number) => (value == null ? "-" : value.toFixed(digits))
const tooBig = (fit: string) => fit === "too_big" || fit === "too big"

function progress(pct: number | null | undefined, eta?: number | null) {
  const done = pct == null ? "starting" : `${Math.round(pct)}%`
  if (eta == null) return done
  return `${done} · ${eta < 60 ? "under a minute left" : `about ${Math.round(eta / 60)} min left`}`
}

function statusLine(st: Status | undefined) {
  if (!st) return "Checking…"
  if (st.bench_running) return "Benchmark running, chat paused"
  if (st.state === "ready") return "Ready"
  if (st.state === "loading") return "Loading into memory…"
  if (st.state === "downloading") return `Downloading ${progress(st.pct)}`
  if (st.state === "error") return "Did not load"
  if (st.state === "stopped") return "Model server stopped"
  return "No model loaded"
}

type View =
  | { type: "models" }
  | { type: "versions"; group: Group; from?: "search" }
  | { type: "search" }
  | { type: "bench" } | { type: "import" } | { type: "server" }

export function DialogLocalCode(props: {
  model?: ModelSelection
  start?: "models" | "vision" | "bench" | "import" | "server"
  // Import is one kind at a time: MCP servers from MCP settings, skills from Skills.
  importKind?: "mcp" | "skill"
}) {
  const dialog = useDialog()
  const [view, setView] = createSignal<View>(
    props.start === "bench" || props.start === "import" || props.start === "server"
      ? { type: props.start } : { type: "models" },
  )
  const [error, setError] = createSignal("")
  const [status, { refetch: refreshStatus, mutate: setStatus }] = load(() => readStatus(true))
  const [catalog, { refetch: refreshCatalog }] = load(() =>
    get<{ groups: Group[]; ram_gb: number }>("/catalog"),
  )
  // Unfinished downloads; an older LocalCode reports only the one running.
  const pending = (): PendingDownload[] => {
    const st = status()
    if (st?.downloads) return st.downloads
    const dl = st?.download
    if (dl?.state !== "downloading") return []
    const left = dl.size_gb != null && dl.pct != null ? (dl.size_gb * (100 - dl.pct)) / 100 : null
    return [{ key: "", filename: "", model: dl.model, display_name: dl.model, state: "downloading", running: true,
      pct: dl.pct, left_gb: left, eta_s: dl.eta_s }]
  }
  const [confirm, setConfirm] = createSignal<{ text: string; action: string; run: () => Promise<unknown> }>()
  const [waiting, setWaiting] = createSignal<string>()
  // The last version picked here, so a failed switch or download can be tried again in one tap.
  const [lastPick, setLastPick] = createSignal<{ group: Group; q: Quant }>()
  // When the current load started, for "Loading… 12 s" (loads take from a few seconds to a minute).
  const [since, setSince] = createSignal<number>()
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(clock))
  createEffect(() => {
    const loading = status()?.state === "loading" || !!waiting()
    if (loading && since() === undefined) setSince(Date.now())
    if (!loading && since() !== undefined) setSince(undefined)
  })
  const elapsed = () => {
    const start = since()
    return start === undefined ? "" : ` ${Math.max(0, Math.round((now() - start) / 1000))} s`
  }
  // Kept here, so going back from a result's sizes shows the same search.
  const [query, setQuery] = createSignal("")

  // Follows downloads, loads and benchmarks while the sheet is open, through the shared reader: once a second while
  // something changes or a switch started here is being followed, slower while nothing does.
  const watcher: Watcher<Status> = {
    next: (next) => {
      const st = status()
      const finished =
        (st?.download?.state === "downloading" && next.download?.state !== "downloading") ||
        (st?.downloads?.length ?? 0) !== (next.downloads?.length ?? 0)
      setStatus(next)
      if (finished) void refreshCatalog()
      followSwitch(next)
    },
    fast: () => !!waiting(),
  }
  onCleanup(statusPoller.watch(watcher as Watcher<PolledStatus>))
  createEffect(() => {
    if (waiting()) statusPoller.hurry()
  })

  // After a switch, select the new model in the composer once the server lists it.
  let listedSince = 0
  function followSwitch(st: Status) {
    const alias = waiting()
    if (!alias) return
    if (st.state === "error") {
      setWaiting(undefined)
      // The status card below says why; nothing more to add here.
      return
    }
    if (st.state !== "ready" || st.current !== alias) return
    const entry = props.model?.list().find((item) => item.provider.id === "localcode" && item.id === alias)
    if (!entry) {
      listedSince ||= Date.now()
      if (Date.now() - listedSince < 10_000) return
    }
    listedSince = 0
    setWaiting(undefined)
    if (entry) props.model?.set({ providerID: "localcode", modelID: alias }, { recent: true })
    void refreshCatalog()
  }

  async function act(run: () => Promise<unknown>) {
    setError("")
    setConfirm(undefined)
    try {
      await run()
      await refreshStatus()
    } catch (e) {
      setError(friendlyError(e instanceof Error ? e.message : String(e)))
    }
  }

  function pick(group: Group, q: Quant) {
    setLastPick({ group, q })
    if (q.downloading) {
      setConfirm({ text: `Stop downloading ${q.label}?`, action: "Stop download", run: () => post("/cancel") })
      return
    }
    if (q.current && status()?.current === q.alias) return
    if (!q.downloaded) {
      setConfirm({
        text: `Download ${group.display_name} ${q.label} (${gb(q.size_gb)}${group.vision && group.vision !== "none" ? ", including image support" : ""}) from Hugging Face to your Mac? It downloads in the background; switch to it when it is done.`,
        action: `Download ${gb(q.size_gb)}`,
        run: () => post("/select", { group: group.key, filename: q.filename, vision: true }),
      })
      return
    }
    // A model already on this Mac whose image file is missing gets it with the switch, as on the Mac.
    const images = group.vision === "download" && (group.vision_size_gb ?? 0) > 0
    setConfirm({
      text: `Switch to ${group.display_name} ${q.label}?${images ? ` Also downloads image support (${gb(group.vision_size_gb)}).` : ""} The model reloads on your Mac; a reply in progress stops.`,
      action: images ? `Switch and download ${gb(group.vision_size_gb)}` : "Switch",
      run: async () => {
        const res = await post<{ already_loaded?: boolean }>("/select", {
          group: group.key,
          filename: q.filename,
          force: true,
          vision: images,
        })
        if (res.already_loaded) props.model?.set({ providerID: "localcode", modelID: q.alias }, { recent: true })
        else setWaiting(q.alias)
      },
    })
  }

  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitleGroup
          title={
            {
              bench: "Benchmark",
              server: "Model server",
              import: props.importKind === "skill" ? "Import skills" : "Import MCP servers",
              models: "Select a model",
              search: "Search Hugging Face",
              versions: view().type === "versions" ? (view() as { group: Group }).group.display_name : "",
            }[view().type]
          }
          description={
            <span data-slot="localcode-status">
              {status()?.current ?? "No model"} · {waiting() ? "Switching…" : statusLine(status())}
              {status()?.state === "loading" || waiting() ? elapsed() : ""}
            </span>
          }
        />
      </DialogHeader>
      <DialogBody>
        {/* Its own scroll area, sized to the visible screen (100dvh: iOS's 100vh is taller than what shows), because
            the shared dialog clips its body and a fitted dialog's scroll area never gets a height. */}
        <div
          class="flex flex-col"
          style={{ "overflow-y": "auto", "max-height": "calc(100dvh - 200px)", "overscroll-behavior": "contain" }}
        >
        <div data-component="localcode-sheet" class="flex flex-col gap-3 px-4 pb-4 text-[14px] leading-5">
          {/* Every unfinished download, running or paused, at the top: it survives a restart of LocalCode on the Mac
              and a reload of this page, so a download is never lost. */}
          <DownloadsList
            downloads={pending()}
            onStop={(d) =>
              setConfirm({
                text: `Stop downloading ${d.display_name}? What is downloaded so far is kept; Resume continues it.`,
                action: "Stop download",
                run: () => post("/cancel"),
              })
            }
            onResume={(d) =>
              void act(() => post("/select", { group: d.key, filename: d.filename, vision: true }).then(() => refreshCatalog()))
            }
            onRemove={(d) =>
              setConfirm({
                text: `Remove the unfinished download of ${d.display_name}? What is downloaded so far is deleted from your Mac.`,
                action: "Remove",
                run: () => post("/cancel", { filename: d.filename, remove: true }).then(() => refreshCatalog()),
              })
            }
          />

          <Show when={confirm()}>
            {(ask) => (
              <div
                data-slot="localcode-confirm"
                class="flex flex-col gap-3 rounded-[8px] border border-v2-border-border-muted px-3 py-3"
              >
                <span class="text-v2-text-text-base">{ask().text}</span>
                <div class="flex justify-end gap-2">
                  <Button variant="ghost" size="large" onClick={() => setConfirm(undefined)}>
                    Cancel
                  </Button>
                  <Button variant="contrast" size="large" onClick={() => void act(ask().run)}>
                    {ask().action}
                  </Button>
                </div>
              </div>
            )}
          </Show>

          <Show when={error()}>
            <span data-slot="localcode-error" class="text-v2-text-feedback-danger-base">
              {error()}
            </span>
          </Show>

          <Show when={status.error && !status()}>
            <span data-slot="localcode-error" class="text-v2-text-feedback-danger-base">
              {status.error}
            </span>
          </Show>

          {/* A switch or a download that failed: why, in plain words, and one tap to try again. */}
          <Show when={!waiting() && status()?.state === "error" && status()}>
            {(st) => (
              <div
                data-slot="localcode-load-failed"
                class="flex flex-col gap-2 rounded-[8px] border border-v2-border-border-muted px-3 py-3"
              >
                <span class="font-semibold text-v2-text-text-base">{st().model ?? "The model"} did not load</span>
                <span class="text-v2-text-text-base">{friendlyError(st().detail || "It stopped while loading.")}</span>
                <Show when={lastPick()}>
                  {(last) => (
                    <div class="flex justify-end">
                      <Button variant="contrast" size="large" onClick={() => pick(last().group, last().q)}>
                        Try again
                      </Button>
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>
          <Show when={!status()?.downloads && status()?.download?.state === "error" && status()?.download}>
            {(dl) => (
              <div
                data-slot="localcode-download-failed"
                class="flex flex-col gap-2 rounded-[8px] border border-v2-border-border-muted px-3 py-3"
              >
                <span class="font-semibold text-v2-text-text-base">Download of {dl().model} stopped</span>
                <span class="text-v2-text-text-base">
                  {friendlyError(dl().detail || "The download did not finish.")} What is already downloaded is kept; trying
                  again resumes it.
                </span>
                <Show when={lastPick()}>
                  {(last) => (
                    <div class="flex justify-end">
                      <Button variant="contrast" size="large" onClick={() => pick(last().group, last().q)}>
                        Try again
                      </Button>
                    </div>
                  )}
                </Show>
              </div>
            )}
          </Show>

          <Switch>
            <Match when={view().type === "models"}>
              <Show when={status()?.vision_available && !status()?.vision}>
                <button
                  type="button"
                  data-action="localcode-vision"
                  class="flex items-center gap-3 rounded-[8px] bg-v2-background-bg-layer-02 px-3 py-3 text-start"
                  onClick={() =>
                    setConfirm({
                      text: `Download image support for ${status()?.current} (${gb(status()?.vision_size_gb)}) so it can read screenshots and photos?`,
                      action: `Download ${gb(status()?.vision_size_gb)}`,
                      run: () => post("/vision/install"),
                    })
                  }
                >
                  <span class="flex-1 text-v2-text-text-base">Let this model read images</span>
                  <span class="text-v2-text-text-muted">{gb(status()?.vision_size_gb)}</span>
                </button>
              </Show>
              {/* The Mac picker's sections, in its order and words: On this Mac, Available (LocalCode's supported
                  models), Community, then Manage with Search Hugging Face. */}
              <Show when={catalog()?.groups.length} fallback={<span class="text-v2-text-text-muted">{catalog.error ? String(catalog.error) : "Loading…"}</span>}>
                <For each={pickerSections(catalog()?.groups ?? [])}>
                  {(section) => (
                    <div data-slot="localcode-section" class="flex flex-col">
                      <span class="px-1 pt-2 text-[13px] font-semibold text-v2-text-text-base">{section.title}</span>
                      <For each={section.groups}>
                        {(group) => (
                          <button
                            type="button"
                            data-action="localcode-group"
                            class="flex min-h-12 items-center gap-3 border-b border-v2-border-border-muted px-1 py-2 text-start last:border-b-0"
                            onClick={() => setView({ type: "versions", group })}
                          >
                            <span class="flex min-w-0 flex-1 flex-col">
                              <span class="truncate text-v2-text-text-base">{group.display_name}</span>
                              <Show when={groupState(group)}>
                                <span class="truncate text-[13px] text-v2-text-text-muted">{groupState(group)}</span>
                              </Show>
                            </span>
                          </button>
                        )}
                      </For>
                    </div>
                  )}
                </For>
                <div data-slot="localcode-section" class="flex flex-col">
                  <span class="px-1 pt-2 text-[13px] font-semibold text-v2-text-text-base">Manage</span>
                  <button
                    type="button"
                    data-action="localcode-hf-search"
                    class="flex min-h-12 items-center gap-3 px-1 py-2 text-start"
                    onClick={() => setView({ type: "search" })}
                  >
                    <span class="flex-1 text-v2-text-text-base">Search Hugging Face…</span>
                  </button>
                </div>
              </Show>
              <Button variant="ghost" size="large" data-action="localcode-bench" onClick={() => setView({ type: "bench" })}>
                Benchmark this model
              </Button>
            </Match>

            <Match when={view().type === "versions" && (view() as { group: Group }).group}>
              {(group) => (
                <Versions
                  group={group()}
                  onPick={(q) => pick(group(), q)}
                  onBack={() =>
                    setView((view() as { from?: string }).from === "search" ? { type: "search" } : { type: "models" })
                  }
                />
              )}
            </Match>

            <Match when={view().type === "search"}>
              <HfSearch
                query={query()}
                onQuery={setQuery}
                onOpen={(r) =>
                  setView({
                    type: "versions",
                    from: "search",
                    group: catalog()?.groups.find((g) => g.key === r.key) ?? {
                      key: r.key,
                      display_name: r.display_name,
                      maker: r.repo.split("/")[0] ?? "",
                      hf_repo: r.repo,
                      current: false,
                      recommended: false,
                      community: r.status === "community",
                    },
                  })
                }
                onBack={() => setView({ type: "models" })}
              />
            </Match>

            <Match when={view().type === "import"}>
              <Import kind={props.importKind ?? "mcp"} onConfirm={setConfirm} onError={setError} onBack={() => dialog.close()} />
            </Match>

            <Match when={view().type === "server"}>
              <Server onConfirm={setConfirm} onError={setError} onBack={() => dialog.close()} />
            </Match>

            <Match when={view().type === "bench"}>
              <Bench
                running={!!status()?.bench_running}
                model={status()?.current ?? undefined}
                onChanged={() => void refreshStatus()}
                onBack={() => (props.start === "bench" ? dialog.close() : setView({ type: "models" }))}
              />
            </Match>
          </Switch>
        </div>
        </div>
      </DialogBody>
    </Dialog>
  )
}

function Versions(props: { group: Group; onPick: (q: Quant) => void; onBack: () => void }) {
  const [quants] = load(
    () => props.group.key,
    (key) =>
      get<{ quants: Quant[]; largest_fit_idx?: number | null; community?: boolean; listing?: boolean; error?: string }>(
        `/quants?group=${encodeURIComponent(key)}`,
      ),
  )
  const max = () => {
    const i = quants()?.largest_fit_idx
    return i == null ? undefined : quants()?.quants[i]?.alias
  }
  const rows = (downloaded: boolean) => (quants()?.quants ?? []).filter((q) => (q.downloaded || q.current) === downloaded)
  const community = () => props.group.community || quants()?.community
  const Row = (q: Quant) => (
    <button
      type="button"
      data-action="localcode-quant"
      disabled={(tooBig(q.fit) || !!q.unsupported) && !q.downloading}
      class="flex min-h-12 items-center gap-3 border-b border-v2-border-border-muted px-1 py-2 text-start last:border-b-0 disabled:opacity-50"
      onClick={() => props.onPick(q)}
    >
      <span class="flex min-w-0 flex-1 flex-col">
        <span class="truncate text-v2-text-text-base">
          {q.label}
          {q.recommended ? " ★" : q.alias === max() ? " max" : ""}
        </span>
        <Show when={q.unsupported}>
          <span class="text-[13px] text-v2-text-text-muted">{q.unsupported}</span>
        </Show>
      </span>
      <span class="w-16 shrink-0 text-end text-[13px] text-v2-text-text-muted">{gb(q.size_gb)}</span>
      <span class="w-24 shrink-0 text-end text-[13px] text-v2-text-text-muted">
        {q.downloading
          ? progress(q.pct)
          : q.loaded || (q.current && q.downloaded)
            ? "Loaded"
            : tooBig(q.fit)
              ? "too big"
              : q.free_gb == null
                ? ""
                : `~${q.free_gb} GB`}
      </span>
    </button>
  )
  const Heading = (title: string) => (
    <div class="flex items-center gap-3 px-1 pt-2 text-[13px] font-semibold text-v2-text-text-base">
      <span class="flex-1">{title}</span>
      <span class="w-16 text-end">Size</span>
      <span class="w-24 text-end">Free RAM</span>
    </div>
  )
  return (
    <div class="flex flex-col gap-1">
      <Show when={!quants.loading} fallback={<span class="text-v2-text-text-muted">Loading…</span>}>
        <Show
          when={!quants.error && !quants()?.error}
          fallback={<span class="text-v2-text-feedback-danger-base">{friendlyError(String(quants.error ?? quants()?.error))}</span>}
        >
          <Show when={rows(true).length}>
            {Heading("Downloaded")}
            <For each={rows(true)}>{Row}</For>
          </Show>
          <Show when={rows(false).length}>
            {Heading("Available to download")}
            <For each={rows(false)}>{Row}</For>
          </Show>
          <Show when={!quants()?.quants.length}>
            <span class="px-1 text-v2-text-text-muted">
              {quants()?.listing ? "Reading model files…" : "No compatible GGUF files."}
            </span>
          </Show>
          <Show when={community()}>
            <span data-slot="localcode-community-note" class="px-1 pt-2 text-[13px] text-v2-text-text-muted">
              Community · Unverified
            </span>
          </Show>
        </Show>
      </Show>
      <Button variant="ghost" size="large" onClick={props.onBack}>
        Back
      </Button>
    </div>
  )
}

// Any GGUF repo on Hugging Face, as on the Mac. The search runs on the Mac (the phone never talks to Hugging Face)
// a moment after typing stops; picking a result opens its sizes, where every download still waits for a tap.
function HfSearch(props: {
  query: string
  onQuery: (value: string) => void
  onOpen: (r: HfResult) => void
  onBack: () => void
}) {
  const [typed, setTyped] = createSignal(props.query)
  const [asked, setAsked] = createSignal(props.query.trim())
  let timer: ReturnType<typeof setTimeout> | undefined
  onCleanup(() => clearTimeout(timer))
  const type = (value: string) => {
    setTyped(value)
    props.onQuery(value)
    clearTimeout(timer)
    timer = setTimeout(() => setAsked(value.trim()), 500)
  }
  const [found] = load(
    () => asked() || undefined,
    (q) => get<{ results: HfResult[]; error?: string }>(`/hf/search?q=${encodeURIComponent(q)}`),
  )
  const error = () => found.error ?? found()?.error
  // Hugging Face's relevance order, as on the Mac: new releases can outrank older popular repos.
  const results = () => (asked() ? (found()?.results ?? []) : [])
  // A result that will not run here says why when tapped (the Mac shows it as a message).
  const [why, setWhy] = createSignal<string>()
  return (
    <div class="flex flex-col gap-1">
      <input
        data-slot="localcode-hf-query"
        type="search"
        enterkeyhint="search"
        autocapitalize="off"
        autocorrect="off"
        spellcheck={false}
        placeholder="Model name"
        class="rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-base px-2 py-2 text-[16px] text-v2-text-text-base"
        value={typed()}
        onInput={(event) => type(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return
          clearTimeout(timer)
          setAsked(typed().trim())
        }}
      />
      <Switch>
        <Match when={!asked()}>
          <span class="px-1 pt-1 text-[13px] text-v2-text-text-muted">
            Model name, for example: granite, qwen coder, mistral
          </span>
        </Match>
        <Match when={found.loading}>
          <span class="px-1 pt-1 text-v2-text-text-muted">Searching…</span>
        </Match>
        <Match when={error()}>
          <span data-slot="localcode-hf-error" class="px-1 pt-1 text-v2-text-feedback-danger-base">
            {String(error())}
          </span>
        </Match>
        <Match when={!results().length}>
          <span class="px-1 pt-1 text-v2-text-text-muted">No GGUF models found. Change the name to search again.</span>
        </Match>
        <Match when={true}>
          <span class="px-1 pt-2 text-[13px] font-semibold text-v2-text-text-base">Hugging Face · “{asked()}”</span>
          <For each={results()}>
            {(r) => (
              <button
                type="button"
                data-action="localcode-hf-result"
                class="flex min-h-12 flex-col border-b border-v2-border-border-muted px-1 py-2 text-start last:border-b-0"
                onClick={() => (r.status === "blocked" ? setWhy(why() === r.repo ? undefined : r.repo) : props.onOpen(r))}
              >
                <span class="flex w-full items-center gap-3">
                  <span class="flex min-w-0 flex-1 flex-col">
                    <span class="break-words text-v2-text-text-base">{hfRowName(r)}</span>
                    <Show when={hfDescription(r)}>
                      <span class="text-[13px] text-v2-text-text-muted">{hfDescription(r)}</span>
                    </Show>
                  </span>
                  <span class="shrink-0 text-[13px] text-v2-text-text-muted">{hfTag(r.status)}</span>
                </span>
                <Show when={why() === r.repo}>
                  <span class="text-[13px] text-v2-text-feedback-danger-base">
                    {r.reason || "This model will not run here."}
                  </span>
                </Show>
              </button>
            )}
          </For>
        </Match>
      </Switch>
      <Button variant="ghost" size="large" onClick={props.onBack}>
        Back
      </Button>
    </div>
  )
}

function Bench(props: { running: boolean; model?: string; onChanged: () => void; onBack: () => void }) {
  const [bench, { refetch, mutate }] = load(() => get<BenchStatus>("/bench"))
  const [history, { refetch: refetchHistory }] = load(() =>
    get<{ runs: HistoryRun[] }>("/bench/history").then((res) => [...res.runs].sort((a, b) => b.date.localeCompare(a.date))),
  )
  const [open, setOpen] = createSignal<string>()
  const [error, setError] = createSignal("")
  const timer = setInterval(() => {
    if (bench()?.state !== "running") return
    void get<BenchStatus>("/bench").then((next) => {
      mutate(next)
      if (next.state !== "running") {
        props.onChanged()
        void refetchHistory()
      }
    })
  }, 1000)
  onCleanup(() => clearInterval(timer))

  const start = () =>
    post("/bench", { runs: 2, sizes: [1024, 8192] })
      .then(() => refetch())
      .then(props.onChanged)
      .catch((e) => setError(e instanceof Error ? e.message : String(e)))
  const cancel = () => post("/bench/cancel").then(() => refetch()).then(props.onChanged)

  return (
    <div class="flex flex-col gap-3">
      <Switch>
        <Match when={bench()?.state === "running"}>
          <span data-slot="localcode-bench-progress" class="text-v2-text-text-base">
            {bench()?.progress ?? "Starting…"}
          </span>
          <Button variant="ghost" size="large" onClick={() => void cancel()}>
            Stop benchmark
          </Button>
        </Match>
        <Match when={true}>
          <Show when={bench()?.state === "done" && bench()?.report}>
            {(report) => (
              <div data-slot="localcode-bench-result" class="flex flex-col gap-1">
                <div class="grid grid-cols-4 gap-2 text-[13px] text-v2-text-text-muted">
                  <span>Prompt</span>
                  <span>First token</span>
                  <span>Prompt tok/s</span>
                  <span>Gen tok/s</span>
                </div>
                <For each={Object.entries(report().sizes).sort((a, b) => Number(a[0]) - Number(b[0]))}>
                  {([size, s]) => (
                    <div class="grid grid-cols-4 gap-2 text-v2-text-text-base">
                      <span>{Math.round(Number(size) / 1024)}K</span>
                      <span>{num(s.ttft_s, 2)} s</span>
                      <span>{num(s.prefill_tps, 0)}</span>
                      <span>{num(s.gen_tps, 1)}</span>
                    </div>
                  )}
                </For>
                <span class="text-[13px] text-v2-text-text-muted">
                  Memory {report().peak_memory_mb == null ? "-" : gb(report().peak_memory_mb! / 1024)}
                </span>
              </div>
            )}
          </Show>
          <span class="text-[13px] text-v2-text-text-muted">
            Measures {props.model ?? "the loaded model"} with 1K and 8K token prompts. Takes 1-2 minutes; chat is paused
            while it runs.
          </span>
          <Button variant="contrast" size="large" disabled={!props.model} onClick={() => void start()}>
            Run benchmark
          </Button>
        </Match>
      </Switch>
      <Show when={error()}>
        <span class="text-v2-text-feedback-danger-base">{error()}</span>
      </Show>
      <Show when={history()?.length}>
        <span class="pt-2 text-[13px] font-semibold text-v2-text-text-base">Past benchmarks</span>
        <For each={history()}>
          {(run) => (
            <button
              type="button"
              data-action="localcode-bench-run"
              class="flex flex-col gap-1 border-b border-v2-border-border-muted px-1 py-2 text-start last:border-b-0"
              onClick={() => setOpen(open() === run.id ? undefined : run.id)}
            >
              <span class="flex gap-2 text-v2-text-text-base">
                <span class="min-w-0 flex-1 truncate">{run.display || run.model}</span>
                <span class="shrink-0 text-[13px] text-v2-text-text-muted">{run.date.replace("T", " ").slice(0, 16)}</span>
              </span>
              <span class="text-[13px] text-v2-text-text-muted">
                gen {num(run.gen_1k, 1)} tok/s{run.on_battery ? " · on battery" : ""}
                {run.throttled ? " · throttled" : ""}
              </span>
              <Show when={open() === run.id}>
                <span data-slot="localcode-bench-detail" class="flex flex-col gap-0.5 text-[13px] text-v2-text-text-base">
                  <span>
                    1K: prompt {num(run.prefill_1k, 0)} tok/s · gen {num(run.gen_1k, 1)} tok/s
                  </span>
                  <span>
                    8K: prompt {num(run.prefill_8k, 0)} tok/s · gen {num(run.gen_8k, 1)} tok/s
                  </span>
                  <span>
                    First token {run.ttft_s == null ? "-" : `${run.ttft_s.toFixed(2)} s`} · Memory{" "}
                    {run.peak_memory_mb == null ? "-" : gb(run.peak_memory_mb / 1024)} · {run.quant} · LocalCode{" "}
                    {run.version}
                  </span>
                  <For each={run.warnings}>{(w) => <span class="text-v2-text-text-muted">{w}</span>}</For>
                  <span class="flex justify-end">
                    <span
                      role="button"
                      tabindex="0"
                      data-action="localcode-bench-delete"
                      class="rounded-[6px] border border-v2-border-border-muted px-3 py-1.5 text-v2-text-text-base"
                      onClick={(event) => {
                        event.stopPropagation()
                        void post("/bench/history/delete", { id: run.id })
                          .then(() => refetchHistory())
                          .catch((e) => setError(e instanceof Error ? e.message : String(e)))
                      }}
                    >
                      Delete
                    </span>
                  </span>
                </span>
              </Show>
            </button>
          )}
        </For>
      </Show>
      <Button variant="ghost" size="large" onClick={props.onBack}>
        Back
      </Button>
    </div>
  )
}

type Ask = { text: string; action: string; run: () => Promise<unknown> }

type ImportItem = {
  id: string
  kind: "mcp" | "skill"
  label: string
  name: string
  status: string
  final_name: string
  warnings: string[]
  command?: string
  url?: string
  env_names?: string[]
  size?: string
}

// MCP servers and skills other agents on this Mac use (Claude Code, Codex, Cursor), as on the Mac (/import). Commands
// are shown with secrets masked; imported servers are switched on and connect straight away.
function Import(props: {
  kind: "mcp" | "skill"
  onConfirm: (ask: Ask | undefined) => void
  onError: (text: string) => void
  onBack: () => void
}) {
  const servers = props.kind === "mcp"
  const [data, { refetch }] = load(() => get<{ items: ImportItem[]; notes: string[] }>("/import/detect"))
  const [picked, setPicked] = createSignal<string[]>([])
  const [done, setDone] = createSignal("")
  const toggle = (id: string) => setPicked((list) => (list.includes(id) ? list.filter((item) => item !== id) : [...list, id]))
  const available = () => (data()?.items ?? []).filter((item) => item.kind === props.kind && item.status !== "exists")

  const apply = () => {
    const items = available().filter((item) => picked().includes(item.id))
    if (!items.length) return
    props.onConfirm({
      text: servers
        ? `Import ${items.length} MCP server${items.length === 1 ? "" : "s"}? ${items.length === 1 ? "It connects" : "They connect"} straight away; switch one off in MCP settings. Your LocalCode settings are backed up first.`
        : `Import ${items.length} skill${items.length === 1 ? "" : "s"}? Your LocalCode settings are backed up first.`,
      action: "Import",
      run: async () => {
        const res = await post<{ servers: string[]; skills: string[] }>("/import/apply", { items: items.map((item) => item.id) })
        setPicked([])
        setDone(
          [res.servers.length ? `${res.servers.length} MCP server${res.servers.length === 1 ? "" : "s"}` : "", res.skills.length ? `${res.skills.length} skill${res.skills.length === 1 ? "" : "s"}` : ""]
            .filter(Boolean)
            .join(" and ") + " imported.",
        )
        await refetch()
      },
    })
  }

  return (
    <div class="flex flex-col gap-1">
      <Show when={done()}>
        <span class="text-v2-text-text-base">{done()}</span>
      </Show>
      <Show when={!data.loading} fallback={<span class="text-v2-text-text-muted">Looking for other agents' settings…</span>}>
        <Show
          when={available().length}
          fallback={
            <span class="text-v2-text-text-muted">
              {data.error ? String(data.error) : `No new ${servers ? "MCP servers" : "skills"} in Claude Code, Codex or Cursor.`}
            </span>
          }
        >
          <For each={available()}>
            {(item) => (
              <button
                type="button"
                data-action="localcode-import-item"
                aria-pressed={picked().includes(item.id)}
                class="flex items-start gap-3 border-b border-v2-border-border-muted px-1 py-2 text-start last:border-b-0"
                onClick={() => toggle(item.id)}
              >
                <span class="pt-0.5 text-v2-text-text-base">{picked().includes(item.id) ? "☑" : "☐"}</span>
                <span class="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span class="text-v2-text-text-base">
                    {item.final_name} <span class="text-[13px] text-v2-text-text-muted">· from {item.label}</span>
                  </span>
                  <Show when={item.command || item.url}>
                    <span class="break-all font-mono text-[12px] text-v2-text-text-muted">{item.command || item.url}</span>
                  </Show>
                  <Show when={item.env_names?.length}>
                    <span class="text-[12px] text-v2-text-text-muted">environment: {item.env_names!.join(", ")} (values stay hidden)</span>
                  </Show>
                  <For each={item.warnings}>{(w) => <span class="text-[12px] text-v2-text-feedback-warning-base">{w}</span>}</For>
                </span>
              </button>
            )}
          </For>
          <Button variant="contrast" size="large" disabled={!picked().length} onClick={apply}>
            Import {picked().length || ""}
          </Button>
        </Show>
      </Show>
      <Button variant="ghost" size="large" onClick={props.onBack}>
        Done
      </Button>
    </div>
  )
}

type ServerInfo = {
  state: string
  detail?: string
  base_url: string
  model?: string | null
  port: number
  preferred_port: number | string | null
  server_running?: boolean
  warmup?: string
  budget?: number
  ctx?: number
  performance?: { decode_tps?: number; prefill_tps?: number; prompt_reuse_estimate_pct?: number }
  machine?: { warnings?: string[]; swap_used_bytes?: number; on_battery?: boolean }
}

// /server, as on the Mac: the model server's state and measured speeds, start or stop it, and its API port. The API
// key is not offered here: it only works on the Mac's own loopback address, so copying it to a phone only spreads it.
function Server(props: { onConfirm: (ask: Ask | undefined) => void; onError: (text: string) => void; onBack: () => void }) {
  const [info, { refetch }] = load(() => get<ServerInfo>("/server"))
  const [port, setPort] = createSignal<string>()
  const [copied, setCopied] = createSignal("")
  const settling = () => ["loading", "downloading", "stopping"].includes(info()?.state ?? "")
  const timer = setInterval(() => settling() && void refetch(), 1500)
  onCleanup(() => clearInterval(timer))

  const change = async (action: "start" | "stop", force = false): Promise<void> => {
    props.onError("")
    const res = await fetch(`/localcode/server/${action}`, {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(force ? { force: true } : {}),
    })
    const body = (await res.json().catch(() => ({}))) as { error?: string; force_required?: boolean }
    if (!res.ok && action === "stop" && body.force_required)
      return props.onConfirm({
        text: `${body.error || "The server may be busy."} Stop anyway? This interrupts requests in every LocalCode window and connected app, then frees model memory. Saved chats stay.`,
        action: "Stop anyway",
        run: () => change("stop", true),
      })
    if (!res.ok) throw new Error(body.error || `LocalCode did not answer (${res.status})`)
    await refetch()
  }

  const savePort = async () => {
    const value = (port() ?? "").trim()
    if (value !== "auto" && (!/^\d+$/.test(value) || Number(value) < 1024 || Number(value) > 65535))
      return props.onError("Enter a port from 1024 to 65535, or auto")
    try {
      const moved = await post<{ base_url: string }>("/server/port", { port: value === "auto" ? null : Number(value) })
      setPort(undefined)
      setCopied(`API moved to ${moved.base_url}. Update other apps to use this address.`)
      await refetch()
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e))
    }
  }

  const copy = (value: string | null | undefined) => {
    if (!value) return
    void navigator.clipboard?.writeText(value).then(
      () => setCopied("Copied"),
      () => setCopied(value),
    )
  }

  const row = (title: string, value: string) => (
    <div class="flex gap-3 border-b border-v2-border-border-muted px-1 py-2 last:border-b-0">
      <span class="w-36 shrink-0 text-v2-text-text-muted">{title}</span>
      <span class="min-w-0 flex-1 break-words text-v2-text-text-base">{value}</span>
    </div>
  )

  return (
    <div data-slot="localcode-server" class="flex flex-col gap-1">
      <Show when={info()} fallback={<span class="text-v2-text-text-muted">{info.error ? String(info.error) : "Loading…"}</span>}>
        {(s) => (
          <>
            {row("Status", s().detail || s().state)}
            {row("Generation", s().performance?.decode_tps != null ? `${s().performance!.decode_tps} tokens/s` : "Not measured yet")}
            {row("Prompt processing", s().performance?.prefill_tps != null ? `${s().performance!.prefill_tps} tokens/s` : "Not measured yet")}
            {row("Prompt reuse", s().performance?.prompt_reuse_estimate_pct != null ? `${s().performance!.prompt_reuse_estimate_pct}% (estimate)` : "Unknown")}
            {row("Context budget", `${s().budget ?? "automatic"} / ${s().ctx ?? "unknown"} tokens`)}
            {row("System swap", s().machine?.swap_used_bytes != null ? `${(s().machine!.swap_used_bytes! / 1024 ** 3).toFixed(2)} GiB` : "Unknown")}
            {row("Power", s().machine?.on_battery == null ? "Unknown" : s().machine!.on_battery ? "Battery" : "External power")}
            <For each={s().machine?.warnings ?? []}>{(w) => row("Warning", w)}</For>
            {row("Prompt cache", s().warmup === "warming" ? "Warming up" : s().warmup === "warm" ? "Warm" : s().warmup === "cold" ? "Cold (first use)" : s().warmup ?? "Unknown")}
            <button type="button" class="text-start" onClick={() => copy(s().base_url)}>
              {row("Base URL", s().base_url)}
            </button>
            <button type="button" class="text-start" onClick={() => copy(s().model)}>
              {row("Model", s().model ?? "No model loaded")}
            </button>
            <Show when={copied()}>
              <span class="px-1 text-[13px] text-v2-text-text-muted">{copied()}</span>
            </Show>
            <Show
              when={port() !== undefined}
              fallback={
                <Button variant="ghost" size="large" onClick={() => setPort(String(s().preferred_port ?? "auto"))}>
                  Change API port (now {s().port})
                </Button>
              }
            >
              <div class="flex items-center gap-2 px-1">
                <input
                  data-slot="localcode-port"
                  class="min-w-0 flex-1 rounded-[6px] border border-v2-border-border-muted bg-v2-background-bg-base px-2 py-2 text-[16px] text-v2-text-text-base"
                  inputmode="numeric"
                  value={port()}
                  onInput={(event) => setPort(event.currentTarget.value)}
                />
                <Button variant="contrast" size="large" onClick={() => void savePort()}>
                  Save
                </Button>
              </div>
            </Show>
            <Show when={!settling()}>
              <Button
                variant={s().server_running ? "ghost" : "contrast"}
                size="large"
                data-action="localcode-server-toggle"
                onClick={() =>
                  props.onConfirm({
                    text: s().server_running
                      ? "Stop the model server? It frees model memory and affects every LocalCode window and API client. Chats stay open."
                      : "Start the model server? It reloads the previous model; loading takes a little while.",
                    action: s().server_running ? "Stop" : "Start",
                    run: () => change(s().server_running ? "stop" : "start"),
                  })
                }
              >
                {s().server_running ? "Stop model server" : "Start model server"}
              </Button>
            </Show>
          </>
        )}
      </Show>
      <Button variant="ghost" size="large" onClick={props.onBack}>
        Done
      </Button>
    </div>
  )
}

export type PhoneSettings = {
  sandbox: boolean
  sandbox_network: boolean
  permissions: "prompt" | "autoaccept"
  disabled_skills: string[]
  reasoning?: ThinkingSetting
  project_context?: boolean
  experimental?: boolean
}

export const getSettings = () => get<PhoneSettings>("/settings")
export const setSettings = (change: Partial<PhoneSettings>) => post<PhoneSettings>("/settings", change)

