import type { SessionMessageAssistant, SessionMessageAssistantTool } from "@opencode/client/promise"
import { Option, Predicate, Schema } from "effect"
import type { ToolProps } from "../tools/tool-renderer"

const decodeInput = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.JsonObject))

const empty: Schema.JsonObject = {}

export function currentToolInput(tool: SessionMessageAssistantTool) {
  if (tool.state.status !== "streaming") return tool.state.input

  return Option.getOrElse(decodeInput(tool.state.input), () => empty)
}

export function currentToolMetadata(tool: SessionMessageAssistantTool) {
  if (!("metadata" in tool.state)) return empty

  return tool.state.metadata ?? empty
}

export function currentToolOutput(tool: SessionMessageAssistantTool) {
  if (tool.state.status === "running") {
    const output = tool.state.metadata.output

    return Predicate.isString(output) ? output : undefined
  }

  if (!("content" in tool.state) || !tool.state.content) return undefined
  const text = tool.state.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("\n")

  return text || undefined
}

/** Image types a tool result can show inline; others stay text-only. */
const TOOL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

/** At most this many images show under one call, the latest ones. */
export const TOOL_IMAGE_LIMIT = 4

/**
 * One image a call returned. `uri` is a `data:` URI, a `media:` ref, or, when the client's store dropped the bytes to
 * save memory, the bare `data:<mime>;base64,` header ({@link toolImageOmitted}); the image at `index` in the call's
 * result is then read back by `callID`.
 */
export type ToolImage = { readonly uri: string; readonly mime: string; readonly callID: string; readonly index: number }

/** Whether a tool image's bytes were dropped from the store and must be read back from the server. */
export function toolImageOmitted(image: Pick<ToolImage, "uri">) {
  return image.uri.startsWith("data:") && image.uri.endsWith(";base64,")
}

/**
 * The images a finished call returned, such as a computer-use screenshot, as `data:` URIs or `media:` refs. Only
 * results the model saw are shown: a running call has none yet.
 */
export function currentToolImages(tool: SessionMessageAssistantTool): ToolImage[] {
  if (tool.state.status !== "completed" && tool.state.status !== "error") return []
  if (!tool.state.content) return []

  return tool.state.content
    .flatMap((item, index) => {
      if (item.type !== "file") return []
      const mime = item.mime.split(";", 1)[0]!.trim().toLowerCase()
      if (!TOOL_IMAGE_MIMES.has(mime)) return []
      if (!item.uri.startsWith("data:image/") && !item.uri.startsWith("media:")) return []

      return [{ uri: item.uri, mime, callID: tool.id, index }]
    })
    .slice(-TOOL_IMAGE_LIMIT)
}

export function currentToolError(tool: SessionMessageAssistantTool) {
  if (tool.state.status !== "error") return undefined

  return tool.state.error.message
}

export function currentToolFailed(tool: SessionMessageAssistantTool) {
  return (
    tool.state.status === "error" ||
    (tool.name === "execute" && executeToolFailed(currentToolMetadata(tool))) ||
    (tool.name === "shell" && tool.state.status === "completed" && shellResultFailed(currentToolMetadata(tool)))
  )
}

export function shellResultFailed(metadata: Schema.JsonObject) {
  // Shell completion reports the process outcome in metadata, not the tool status.
  return metadata.timeout === true || (Predicate.isNumber(metadata.exit) && metadata.exit !== 0)
}

function executeToolFailed(metadata: Schema.JsonObject) {
  return metadata.error === true || executeToolCalls(metadata).some((call) => call.status === "error")
}

const decodeExecuteCall = Schema.decodeUnknownOption(
  Schema.Struct({
    tool: Schema.String,
    status: Schema.Literals(["running", "completed", "error"]),
    input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
)

export type ExecuteToolCall = Option.Option.Value<ReturnType<typeof decodeExecuteCall>>

// Code Mode streams the tools a script calls through metadata rather than child tool parts.
export function executeToolCalls(metadata: ToolProps["metadata"]): ExecuteToolCall[] {
  const calls = metadata.toolCalls

  if (!Array.isArray(calls)) return []

  return calls.flatMap((call) => Option.toArray(decodeExecuteCall(call)))
}

const isCallArg = Schema.is(Schema.Union([Schema.String, Schema.Number, Schema.Boolean]))

export function executeToolCallArgs(call: ExecuteToolCall) {
  return Object.entries(call.input ?? {})
    .filter(([, value]) => isCallArg(value))
    .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, " ")}`)
}

// Collapsed rows name the failed call, or else the latest one.
export function executeToolSubtitle(calls: readonly ExecuteToolCall[]) {
  const call = calls.find((item) => item.status === "error") ?? calls.at(-1)

  if (!call) return undefined
  const args = executeToolCallArgs(call)

  return args.length ? `${call.tool} [${args.join(", ")}]` : call.tool
}

export function currentToolHasLoadedFiles(tool: SessionMessageAssistantTool) {
  if (tool.name !== "read" || tool.state.status !== "completed") return false
  const loaded = tool.state.metadata?.loaded

  return Array.isArray(loaded) && loaded.some(Predicate.isString)
}

export function readImagePath(input: ToolProps["input"]) {
  if (!Predicate.isString(input.path) || !/\.(png|jpe?g|gif|webp|svg|avif|bmp|ico)$/i.test(input.path)) return

  return input.path.replaceAll("\\", "/")
}

// Plain file reads render as one comma-separated row; images and loaded instructions keep their own rows.
export function currentToolGroupedRead(tool: SessionMessageAssistantTool) {
  return (
    tool.name === "read" &&
    tool.state.status !== "error" &&
    !readImagePath(currentToolInput(tool)) &&
    !currentToolHasLoadedFiles(tool)
  )
}

export function currentContentDefaultOpen(
  content: SessionMessageAssistant["content"][number],
  shellExpanded: boolean,
  editExpanded: boolean,
) {
  if (content.type !== "tool") return undefined

  // Errored tools render the error card, which starts collapsed.
  if (content.state.status === "error") return false

  if (content.name === "shell" || content.name === "execute") return shellExpanded

  if (content.name === "patch") return editExpanded

  if (content.name !== "edit" && content.name !== "write") return undefined

  if (!editExpanded) return false
  const files = currentToolMetadata(content).files

  if (!Array.isArray(files) || files.length === 0) return true

  return !files.every((file) => Predicate.hasProperty(file, "status") && file.status === "deleted")
}
