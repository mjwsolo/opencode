import { describe, expect, test } from "bun:test"
import { WebSearchDuckDuckGo } from "../../src/plugin/websearch/duckduckgo"
import {
  createStatusFeed,
  inputs,
  loaded,
  localTitle,
  localToolSchema,
  nextStatusDelay,
  pinSideRequest,
  STATUS_FAIL_MAX_MS,
  STATUS_FAST_MS,
  STATUS_STEADY_MAX_MS,
  STATUS_STEADY_MIN_MS,
  variants,
  type Status,
} from "../../src/plugin/provider/localcode"
import { LocalContext } from "../../src/session/local-context"
import { LocalCodeTools } from "../../src/plugin/provider/localcode-tools"

describe("localcode provider", () => {
  test("only a ready supervisor reports a loaded model", () => {
    expect(loaded(undefined)).toBeUndefined()
    expect(loaded({ current: "qwen", state: "loading" })).toBeUndefined()
    expect(loaded({ current: "qwen", state: "ready", ctx: 32768, budget: 40000, vision: true })).toEqual({
      alias: "qwen",
      vision: true,
      context: 32768,
      budget: 32768,
    })
    expect(loaded({ current: "qwen", state: "ready" })).toEqual({
      alias: "qwen",
      vision: false,
      context: undefined,
      budget: undefined,
    })
  })

  test("only the ready loaded model with a projector accepts images", () => {
    const ready = loaded({ current: "gemma", state: "ready", vision: true })
    expect(inputs("gemma", ready)).toEqual(["text", "image"])
    expect(inputs("qwen", ready)).toEqual(["text"])
    expect(inputs("gemma", loaded({ current: "gemma", state: "loading", vision: true }))).toEqual(["text"])
    expect(inputs("gemma", loaded({ current: "gemma", state: "ready", vision: false }))).toEqual(["text"])
    expect(inputs("gemma", undefined)).toEqual(["text"])
  })

  test("thinking variants switch the chat template, except for Muse Glimmer", () => {
    expect(variants("qwen3").map((item) => String(item.id))).toEqual(["none", "thinking"])
    expect(variants("muse-glimmer-q4")).toEqual([])
  })

  test("titles come from the user's first message without a model request", () => {
    expect(localTitle("  hello\nworld  ")).toBe("hello world")
    expect(localTitle("x".repeat(150))).toBe("x".repeat(97) + "...")
    expect(localTitle("Original request:\nfix the bug\n\nRecent conversation:\nUser: more")).toBe("fix the bug")
    expect(localTitle("   ")).toBeUndefined()
    expect(localTitle("Here is the first message of the conversation:\n\n<message>\nhello there\n</message>\n\nReply with only the title.")).toBe("hello there")
  })

  test("side requests go to the last slot", () => {
    const body = JSON.stringify({ messages: [] })
    expect(JSON.parse(pinSideRequest(body, 4)).id_slot).toBe(3)
    expect(pinSideRequest(body, 1)).toBe(body)
    expect(pinSideRequest(JSON.stringify({ id_slot: 0 }), 4)).toBe(JSON.stringify({ id_slot: 0 }))
    expect(pinSideRequest("not json", 4)).toBe("not json")
    const tools = JSON.stringify({ messages: [], tools: [{ type: "function" }] })
    expect(pinSideRequest(tools, 4)).toBe(tools)
    const long = JSON.stringify({ messages: [{ role: "user", content: "x".repeat(30_000) }] })
    expect(pinSideRequest(long, 4)).toBe(long)
  })
})

describe("local tool schemas", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    title: "Edit",
    type: "object",
    properties: {
      path: { type: "string", description: "d".repeat(200), default: "x", examples: ["a"] },
      mode: { anyOf: [{ type: "string", enum: ["a", "b"], title: "Mode" }, { type: "null" }] },
      title: { type: "string" },
    },
    required: ["path"],
  }

  test("documentation keywords go and long descriptions are capped", () => {
    const out = LocalContext.compactToolSchema(schema) as any
    expect(out.$schema).toBeUndefined()
    expect(out.title).toBeUndefined()
    expect(out.properties.path).toEqual({ type: "string", description: "d".repeat(157) + "…" })
    expect(out.properties.mode.anyOf[0]).toEqual({ type: "string", enum: ["a", "b"] })
    // A property that happens to be named "title" is part of the argument surface.
    expect(out.properties.title).toEqual({ type: "string" })
    expect(out.required).toEqual(["path"])
    expect(schema.properties.path.default).toBe("x")
  })

  test("full context keeps documentation; the size budget always applies", () => {
    expect(localToolSchema(schema as any, true)).toBe(schema as any)
    expect((localToolSchema(schema as any, false) as any).properties.path.default).toBeUndefined()
    const big = {
      type: "object",
      properties: Object.fromEntries(
        Array.from({ length: 30 }, (_, i) => [`arg${i}`, { type: "string", description: "x".repeat(100) }]),
      ),
    }
    expect(JSON.stringify(localToolSchema(big as any, true)).length).toBeLessThanOrEqual(2000)
  })
})

describe("duckduckgo web search", () => {
  test("parses result titles, redirect URLs and snippets", () => {
    const html = `
      <div class="result"><a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa&amp;rut=x">Example <b>A</b></a>
      <a class="result__snippet" href="#">First &amp; best</a></div>
      <div class="result"><a class="result__a" href="https://example.org/b">B</a>
      <a class="result__snippet" href="#">Second</a></div>`
    expect(WebSearchDuckDuckGo.parse(html)).toEqual([
      { url: "https://example.com/a", title: "Example A", content: "First & best", time: {} },
      { url: "https://example.org/b", title: "B", content: "Second", time: {} },
    ])
    expect(WebSearchDuckDuckGo.parse(html, 1)).toHaveLength(1)
  })
})

describe("LocalCodeTools.lean", () => {
  test("built-in tools get compact descriptions without changing their argument surface", () => {
    const input = {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command string to execute" },
        workdir: { type: "string", description: "x".repeat(158) },
      },
      required: ["command"],
    }
    const tool = {
      description: "Execute a shell command and return its output. Commands run on macOS using zsh. " + "y".repeat(400),
      input: input as unknown,
    }
    LocalCodeTools.lean("shell", tool)
    expect(tool.description).toContain("Commands run on macOS using zsh.")
    expect(tool.description.length).toBeLessThan(300)
    const lean = tool.input as typeof input
    expect(lean.properties.workdir.description.length).toBeLessThan(100)
    expect(lean.properties.command).toEqual(input.properties.command)
    expect(lean.required).toEqual(["command"])
    // the registry's schema is never mutated
    expect(input.properties.workdir.description).toBe("x".repeat(158))
  })

  test("tools without a compact form are left alone", () => {
    const tool = { description: "custom", input: { type: "object", properties: {} } as unknown }
    LocalCodeTools.lean("my_mcp_tool", tool)
    expect(tool.description).toBe("custom")
  })
})

describe("the shared supervisor status reader", () => {
  const harness = (answers: (Status | undefined)[]) => {
    const timers: { run: () => void; ms: number }[] = []
    let calls = 0
    let open = 0
    let maxOpen = 0
    const feed = createStatusFeed(
      async () => {
        calls++
        open++
        maxOpen = Math.max(maxOpen, open)
        await Promise.resolve()
        open--
        return answers.length > 1 ? answers.shift() : answers[0]
      },
      {
        set: (run, ms) => {
          const t = { run, ms }
          timers.push(t)
          return t
        },
        clear: (t) => timers.splice(timers.indexOf(t as never), 1),
      },
    )
    const tick = async () => {
      timers.shift()?.run()
      for (let i = 0; i < 10; i++) await Promise.resolve()
    }
    return { feed, timers, tick, calls: () => calls, maxOpen: () => maxOpen }
  }

  test("plugin instances share reads and wake only on a change", async () => {
    const ready = { current: "a", state: "ready" }
    const h = harness([ready, ready, ready, { current: "b", state: "ready" }])
    const [one, two] = await Promise.all([h.feed.current(), h.feed.current()])
    expect(h.calls()).toBe(1)
    expect(one.version).toBe(two.version)
    const woken: string[] = []
    h.feed.changed(one.version, (v) => woken.push("one:" + v.status?.current))
    h.feed.changed(two.version, (v) => woken.push("two:" + v.status?.current))
    expect(h.timers.length).toBe(1)
    await h.tick()
    await h.tick()
    expect(woken).toEqual([])
    await h.tick()
    expect(woken).toEqual(["one:b", "two:b"])
    expect(h.calls()).toBe(4)
    expect(h.maxOpen()).toBe(1)
  })

  test("slower while steady, fast while loading, no reads once nobody waits", async () => {
    const h = harness([{ state: "loading" }, { state: "loading" }, { state: "ready", current: "a" }])
    const first = await h.feed.current()
    const cancel = h.feed.changed(first.version, () => {})
    expect(h.timers[0]!.ms).toBe(STATUS_FAST_MS)
    cancel()
    expect(h.timers.length).toBe(0)
    expect(nextStatusDelay({ previous: 2_000, status: { state: "ready" }, changed: false })).toBe(4_000)
    expect(nextStatusDelay({ previous: 4_000, status: { state: "ready" }, changed: false })).toBe(STATUS_STEADY_MAX_MS)
    expect(nextStatusDelay({ previous: 6_000, status: undefined, changed: false })).toBe(STATUS_FAIL_MAX_MS)
    expect(nextStatusDelay({ previous: 6_000, status: { state: "ready" }, changed: true })).toBe(STATUS_STEADY_MIN_MS)
  })
})
