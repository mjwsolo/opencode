import path from "node:path"
import { expect } from "bun:test"
import { OpenCode, type SessionMessageInfo } from "@opencode/client"
import { Session } from "@opencode/schema/session"
import { Effect } from "effect"
import { tmpdirScoped } from "../../core/test/fixture/tmpdir"
import { it } from "../../core/test/lib/effect"
import { ServerFetch } from "../src/fetch"

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
const big = "A".repeat(200_000)

const assistant: SessionMessageInfo = {
  id: "msg_tool_file_assistant",
  type: "assistant",
  agent: "build",
  model: { providerID: "test", id: "test" },
  content: [
    {
      type: "tool",
      id: "call_shot",
      name: "computer_get_desktop_state",
      executed: true,
      state: {
        status: "completed",
        input: {},
        content: [
          { type: "text", text: "desktop" },
          { type: "file", uri: `data:image/png;base64,${png}`, mime: "image/png" },
        ],
      },
      time: { created: 110, ran: 111, completed: 112 },
    },
    {
      type: "tool",
      id: "call_other",
      name: "computer_get_desktop_state",
      executed: true,
      state: {
        status: "completed",
        input: {},
        content: [{ type: "file", uri: `data:image/png;base64,${big}`, mime: "image/png" }],
      },
      time: { created: 113, ran: 114, completed: 115 },
    },
  ],
  finish: "stop",
  time: { created: 110, completed: 120 },
}

it.live("one tool file is served without the rest of its message", () =>
  Effect.gen(function* () {
    const dir = (yield* tmpdirScoped("opencode-tool-file-")).path
    yield* Effect.gen(function* () {
      const database = path.join(dir, "opencode.db")
      const handler = yield* ServerFetch.make({
        app: { version: "test" },
        database: { path: database },
        config: { directory: dir, project: false, content: "{}" },
        models: { fetch: false },
        fs: { filewatcher: false },
      })
      let bytes = 0
      const client = OpenCode.make({
        baseUrl: "http://opencode.local",
        fetch: Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const response = await handler(new Request(input, init))
            bytes += (await response.clone().arrayBuffer()).byteLength
            return response
          },
          { preconnect: fetch.preconnect },
        ),
      })
      const sessionID = Session.ID.create()
      yield* Effect.promise(async () => {
        const template = await client.session.create({ title: "Tool file" })
        await client.experimental.session.import({ info: { ...template, id: sessionID }, messages: [assistant] })
        bytes = 0
        const file = await client.session.message.toolFile({
          sessionID,
          messageID: assistant.id,
          callID: "call_shot",
          index: "1",
        })
        expect(file).toEqual({ uri: `data:image/png;base64,${png}`, mime: "image/png" })
        // The other call's 200 KB screenshot did not travel with it.
        expect(bytes).toBeLessThan(2_000)
        // Not a file, or no such call: not found.
        await expect(
          client.session.message.toolFile({ sessionID, messageID: assistant.id, callID: "call_shot", index: "0" }),
        ).rejects.toBeDefined()
        await expect(
          client.session.message.toolFile({ sessionID, messageID: assistant.id, callID: "nope", index: "0" }),
        ).rejects.toBeDefined()
      })
    }).pipe(Effect.scoped)
  }),
)
