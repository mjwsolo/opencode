import { describe, expect, test } from "bun:test"
import { createRequire } from "node:module"
import { render } from "solid-js/web"
import { OFFLINE, type PendingDownload } from "@/localcode/picker"

// Bun does not compile Solid JSX: compile the real row (and its buttons) with the same presets as Vite.
const require = createRequire(import.meta.url)
const solid = createRequire(require.resolve("vite-plugin-solid"))
const { transformSync } = solid("@babel/core")
Bun.plugin.clearAll()
Bun.plugin({
  name: "localcode-downloads-solid",
  setup(build) {
    build.onLoad({ filter: /\.tsx$/ }, async (args) => ({
      contents: transformSync(await Bun.file(args.path).text(), {
        filename: args.path,
        presets: [solid.resolve("babel-preset-solid"), solid.resolve("@babel/preset-typescript")],
      }).code,
      loader: "js",
    }))
  },
})
const { DownloadsList } = await import("@/localcode/downloads")

const base = { key: "qwen", filename: "q.gguf", model: "q", display_name: "Qwen 3.8 27B" }

function mount(downloads: PendingDownload[]) {
  const calls: string[] = []
  const root = document.createElement("div")
  document.body.appendChild(root)
  const dispose = render(
    () =>
      DownloadsList({
        downloads,
        onStop: (d) => calls.push(`stop ${d.filename}`),
        onResume: (d) => calls.push(`resume ${d.filename}`),
        onRemove: (d) => calls.push(`remove ${d.filename}`),
      }),
    root,
  )
  const cleanup = () => {
    dispose()
    root.remove()
  }
  return { root, calls, cleanup }
}

const click = (root: HTMLElement, action: string) =>
  (root.querySelector(`[data-action="localcode-download-${action}"]`) as HTMLElement).click()

describe("the phone sheet's Downloading rows", () => {
  test("a running download shows its progress and what is left, with Stop", () => {
    const { root, calls, cleanup } = mount([{ ...base, state: "downloading", running: true, pct: 30, left_gb: 3.9 }])
    expect(root.textContent).toContain("Downloading")
    expect(root.querySelector('[data-slot="localcode-download"]')?.textContent).toContain("Qwen 3.8 27B")
    expect(root.querySelector('[data-slot="localcode-download-line"]')?.textContent).toBe("Downloading 30% · 3.9 GB left")
    expect(root.querySelector('[data-action="localcode-download-resume"]')).toBeNull()
    click(root, "stop")
    expect(calls).toEqual(["stop q.gguf"])
    cleanup()
  })

  test("a paused download offers Resume and Remove, and says why it stopped", () => {
    const { root, calls, cleanup } = mount([
      { ...base, state: "paused", pct: 30, detail: "Not enough disk space to finish the download. Free up space and retry." },
    ])
    expect(root.querySelector('[data-slot="localcode-download-line"]')?.textContent).toBe("Paused at 30%")
    expect(root.querySelector('[data-slot="localcode-download-error"]')?.textContent).toContain("Not enough disk space")
    click(root, "resume")
    click(root, "remove")
    expect(calls).toEqual(["resume q.gguf", "remove q.gguf"])
    cleanup()
  })

  test("no internet reads in plain words and keeps Stop", () => {
    const { root, cleanup } = mount([
      { ...base, state: "paused", running: true, offline: true, pct: 30, detail: OFFLINE },
    ])
    expect(root.querySelector('[data-slot="localcode-download-line"]')?.textContent).toBe(OFFLINE)
    expect(root.querySelector('[data-action="localcode-download-stop"]')).not.toBeNull()
    expect(root.querySelector('[data-slot="localcode-download-error"]')).toBeNull()
    cleanup()
  })

  test("nothing unfinished, nothing shown", () => {
    const { root, cleanup } = mount([])
    expect(root.textContent).toBe("")
    cleanup()
  })
})
