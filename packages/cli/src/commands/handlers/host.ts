import path from "node:path"
import { Effect, FileSystem, Option } from "effect"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Config } from "../../config"
import { RemoteAccess } from "../../services/remote-access"
import { RemoteHost } from "../../services/remote-host"
import { Tailscale } from "../../services/tailscale"
import { SignalExit } from "../../signal-exit"

// `localcode host`: what the TUI does for /remote, with no terminal. Starts the private server as the TUI does, shares
// it over Tailscale at launch, and takes device commands (sign out, allow again) on <run dir>/host.sock. Runs until
// SIGTERM or SIGINT.
export default Runtime.handler(
  Commands.commands.host,
  Effect.fnUntraced(function* (input) {
    const directory = Option.getOrUndefined(input.dir)
    if (directory !== undefined) {
      process.chdir(directory)
      // The server's non-TUI modes take their directory from PWD.
      process.env.PWD = process.cwd()
    }
    // Loaded after the chdir: the private server starts in the folder current when its module loads.
    const { ServerConnection } = yield* Effect.promise(() => import("../../services/server-connection"))
    const server = yield* ServerConnection.resolve({
      mismatch: "replace",
      onStart: () => void process.stderr.write("localcode host: starting background server\n"),
    })
    const config = yield* Config.Service
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const runPromise = Effect.runPromiseWith(context)
    const remote = RemoteAccess.make({
      target: server.endpoint.url,
      authorization: RemoteAccess.basicAuthorization(server.endpoint.auth),
      control: RemoteHost.localControl(),
      settings: RemoteHost.settingsAccess({
        get: () => runPromise(config.get()),
        update: (update) => runPromise(config.update(update)),
      }),
    })
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () => RemoteHost.serve({ remote, socket: path.join(RemoteHost.runDir(), "host.sock") }),
        catch: (cause) => new Error(`localcode host: ${cause instanceof Error ? cause.message : String(cause)}`),
      }),
      (host) =>
        Effect.promise(async () => {
          Tailscale.stopConnecting()
          await host.close()
          SignalExit.markClean()
        }),
    )
    return yield* Effect.never
  }),
)
