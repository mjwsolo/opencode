import { describe, expect, test } from "bun:test"
import type { SessionMessageAssistantTool } from "@opencode/client/promise"
import {
  currentToolError,
  currentToolImages,
  currentToolInput,
  currentToolMetadata,
  currentToolOutput,
  TOOL_IMAGE_LIMIT,
} from "./current-tool-state"

const time = { created: 1 }

describe("current tool state", () => {
  test("decodes complete streaming input", () => {
    const tool = {
      type: "tool",
      id: "tool_streaming",
      name: "edit",
      state: { status: "streaming", input: '{"path":"src/session.ts"}' },
      time,
    } satisfies SessionMessageAssistantTool

    expect(currentToolInput(tool)).toEqual({ path: "src/session.ts" })
    expect(currentToolMetadata(tool)).toEqual({})
  })

  test("uses an empty input until streaming JSON is complete", () => {
    const tool = {
      type: "tool",
      id: "tool_partial",
      name: "edit",
      state: { status: "streaming", input: '{"path":' },
      time,
    } satisfies SessionMessageAssistantTool

    expect(currentToolInput(tool)).toEqual({})
  })

  test("preserves running input and metadata", () => {
    const input = { command: "bun test src/timeline" }
    const metadata = { background: true, output: "Running timeline tests..." }

    const tool = {
      type: "tool",
      id: "tool_running",
      name: "shell",
      state: { status: "running", input, metadata },
      time,
    } satisfies SessionMessageAssistantTool

    expect(currentToolInput(tool)).toBe(input)
    expect(currentToolMetadata(tool)).toBe(metadata)
    expect(currentToolOutput(tool)).toBe("Running timeline tests...")
  })

  test("reads completed text without converting file content", () => {
    const tool = {
      type: "tool",
      id: "tool_completed",
      name: "read",
      state: {
        status: "completed",
        input: { path: "src/session.ts" },
        content: [
          { type: "text", text: "first" },
          { type: "file", mime: "text/plain", uri: "file:///src/session.ts", name: "session.ts" },
          { type: "text", text: "second" },
        ],
        metadata: { loaded: ["src/session.ts"] },
      },
      time,
    } satisfies SessionMessageAssistantTool

    expect(currentToolOutput(tool)).toBe("first\nsecond")
    expect(currentToolMetadata(tool)).toBe(tool.state.metadata)
  })

  test("keeps structured errors at the current boundary", () => {
    const tool = {
      type: "tool",
      id: "tool_error",
      name: "shell",
      state: {
        status: "error",
        input: { command: "bun test" },
        error: { type: "ToolExecutionError", message: "Command failed" },
      },
      time,
    } satisfies SessionMessageAssistantTool

    expect(currentToolError(tool)).toBe("Command failed")
    expect(currentToolOutput(tool)).toBeUndefined()
  })

  test("lists the images a finished call returned, such as a screenshot", () => {
    const tool = {
      type: "tool",
      id: "tool_screenshot",
      name: "computer_get_window_state",
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "text", text: "window state" },
          { type: "file", uri: "data:image/jpeg;base64,AAAA", mime: "image/jpeg" },
          { type: "file", uri: "media:" + "a".repeat(64), mime: "image/PNG" },
          { type: "file", uri: "data:application/pdf;base64,AAAA", mime: "application/pdf" },
          { type: "file", uri: "data:image/svg+xml;base64,AAAA", mime: "image/svg+xml" },
          { type: "file", uri: "https://example.com/a.png", mime: "image/png" },
        ],
      },
      time,
    } satisfies SessionMessageAssistantTool

    expect(currentToolImages(tool)).toEqual([
      { uri: "data:image/jpeg;base64,AAAA", mime: "image/jpeg" },
      { uri: "media:" + "a".repeat(64), mime: "image/png" },
    ])
    expect(currentToolOutput(tool)).toBe("window state")
  })

  test("shows no images while a call runs, and only the latest few", () => {
    const running = {
      type: "tool",
      id: "tool_running_screenshot",
      name: "computer_zoom",
      state: { status: "running", input: {}, metadata: {} },
      time,
    } satisfies SessionMessageAssistantTool
    expect(currentToolImages(running)).toEqual([])

    const many = {
      type: "tool",
      id: "tool_many",
      name: "computer_zoom",
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "text", text: "shots" },
          ...Array.from({ length: TOOL_IMAGE_LIMIT + 2 }, (_, index) => ({
            type: "file" as const,
            uri: `data:image/png;base64,${index}`,
            mime: "image/png",
          })),
        ],
      },
      time,
    } satisfies SessionMessageAssistantTool
    const images = currentToolImages(many)
    expect(images).toHaveLength(TOOL_IMAGE_LIMIT)
    expect(images.at(-1)?.uri).toBe(`data:image/png;base64,${TOOL_IMAGE_LIMIT + 1}`)
  })
})
