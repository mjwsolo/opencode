import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { run } from "@opencode/tui"
import { Commands } from "../commands"
import { Runtime } from "../../framework/runtime"
import { Config } from "../../config"
import { Context, Effect, FileSystem, Option, Queue, Semaphore } from "effect"
import { ServerConnection } from "../../services/server-connection"
import { Updater } from "../../services/updater"
import { UpdatePreflight } from "../../services/update-preflight"
import { Npm } from "@opencode/util/npm"
import { OPENCODE_ARTIFACT, OPENCODE_CHANNEL, OPENCODE_HIGHLIGHTS, OPENCODE_VERSION } from "../../version"
import { Env } from "../../env"
import { Service } from "@opencode/client/effect/service"
import { OpenCode } from "@opencode/client/promise"
import { findSession } from "../../session-target"
import { errorMessage } from "../../util/error"
import { RemoteAccess } from "../../services/remote-access"
import { Tailscale } from "../../services/tailscale"

export default Runtime.handler(Commands, (input) =>
  Effect.gen(function* () {
    const requestedDirectory = Option.getOrUndefined(input.directory)
    const requestedServer = Option.getOrUndefined(input.server)
    if (requestedDirectory !== undefined) process.chdir(requestedDirectory)
    const preflight = UpdatePreflight.make()
    yield* Effect.addFinalizer(() => Effect.promise(() => preflight.close()))
    const serviceStarts = yield* Queue.unbounded<{
      readonly reason: "missing" | "version-mismatch"
      readonly previousVersion?: string
    }>()
    yield* Queue.take(serviceStarts).pipe(
      Effect.flatMap((event) => Effect.logInfo("background service starting", event)),
      Effect.forever,
      Effect.forkScoped,
    )
    const server = yield* ServerConnection.resolve({
      server: requestedServer,
      standalone: input.standalone,
      mismatch: "replace",
      onStart: (reason, previousVersion) => {
        Queue.offerUnsafe(serviceStarts, { reason, previousVersion })
        if (reason === "version-mismatch" && preflight.begin(previousVersion)) return
        process.stderr.write(
          reason === "version-mismatch"
            ? "Restarting background server (version mismatch)...\n"
            : "Starting background server...\n",
        )
      },
    }).pipe(
      Effect.tapError(() =>
        Effect.promise(() => preflight.fail("OpenCode update could not start the new background service")),
      ),
    )
    const session = Option.getOrUndefined(input.session)
    // A missing --session ID becomes the ID of the session the first prompt creates.
    const sessionExists =
      session !== undefined &&
      (yield* Effect.tryPromise({
        try: () =>
          findSession(OpenCode.make({ baseUrl: server.endpoint.url, headers: Service.headers(server.endpoint) }), session),
        catch: (cause) => new Error(errorMessage(cause)),
      })) !== undefined
    const updater = yield* Updater.Service
    let installing: string | undefined
    let latest: Updater.RunResult | undefined
    const installListeners = new Set<(version: string) => void>()
    const resultListeners = new Set<(result: Updater.RunResult) => void>()
    // Background checks, `/update` lookups, and manual installs take turns so two installs never overlap.
    const checking = yield* Semaphore.make(1)
    // No background release checks: LocalCode updates through its own installer.
    preflight.loading()
    const config = yield* Config.Service
    const npm = yield* Npm.Service
    const fileSystem = yield* FileSystem.FileSystem
    const runServicePromise = Effect.runPromiseWith(Context.make(FileSystem.FileSystem, fileSystem))
    const context = yield* Effect.context<FileSystem.FileSystem>()
    const runFork = Effect.runForkWith(context)
    const runPromise = Effect.runPromiseWith(context)
    const service = server.service
    // Phone access forwards to the TUI's own private server; a --server client does not own one.
    const remote =
      requestedServer === undefined
        ? {
            ...RemoteAccess.make({
              target: server.endpoint.url,
              authorization: RemoteAccess.basicAuthorization(server.endpoint.auth),
              // The launcher's model manager on loopback, so the phone can switch models, add vision and benchmark.
              control: localControl(),
              // /permissions and /skills switches, through the same settings file the Mac's dialogs write.
              settings: {
                get: () => runPromise(config.get()).then(phoneSettings),
                set: (change) =>
                  runPromise(
                    config.update((draft) => {
                      const session = ((draft as any).session ??= {})
                      for (const [key, value] of Object.entries(change)) {
                        if (key === "disabled_skills" && Array.isArray(value) && value.length === 0) delete session[key]
                        else session[key] = value
                      }
                    }),
                  ).then(phoneSettings),
              },
            }),
            // Tailscale setup from inside /remote, so the owner never leaves LocalCode on the Mac.
            tailscale: {
              status: Tailscale.status,
              installSize: Tailscale.installSize,
              install: Tailscale.install,
              connect: Tailscale.connect,
              open: Tailscale.open,
              iphoneAppURL: Tailscale.IPHONE_APP_URL,
            },
          }
        : undefined
    if (remote)
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => {
          Tailscale.stopConnecting()
          return remote.stop()
        }),
      )
    yield* run({
      remote,
      app: {
        name: process.env.OPENCODE_CLIENT ?? OPENCODE_ARTIFACT,
        version: displayVersion(),
        channel: process.env.OPENCODE_TUI_CHANNEL ?? OPENCODE_CHANNEL,
        highlights: OPENCODE_HIGHLIGHTS,
      },
      server: {
        endpoint: server.endpoint,
        // Managed and standalone servers run here; an explicit --server may be on another machine.
        local: requestedServer === undefined,
        service: service
          ? {
              reconnect: (signal) => runServicePromise(service.reconnect(), { signal }),
              restart: () => runServicePromise(service.restart()),
            }
          : undefined,
      },
      args: {
        continue: input.continue,
        sessionID: sessionExists ? session : undefined,
        newSessionID: sessionExists ? undefined : session,
        prompt: Option.getOrUndefined(input.prompt),
        model: Option.getOrUndefined(input.model),
        auto: input.auto || input.yolo || input.dangerouslySkipPermissions,
      },
      config: {
        path: config.path,
        get: () => runPromise(config.get()),
        update: (update) => runPromise(config.update(update)),
      },
      updater: {
        remote: requestedServer !== undefined,
        subscribe: (notify) => {
          if (latest) notify(latest)
          resultListeners.add(notify)
          return () => resultListeners.delete(notify)
        },
        check: (signal, notify) => {
          if (installing) notify(installing)
          installListeners.add(notify)
          return runPromise(checking.withPermits(1)(updater.check()), { signal }).finally(() =>
            installListeners.delete(notify),
          )
        },
        apply: (version) => runPromise(checking.withPermits(1)(updater.apply(version))),
      },
      packages: {
        // TUI plugin packages are never downloaded; only an installed package loads.
        prepare: (spec) => runPromise(npm.resolve(spec)),
      },
      environment: requestedServer === undefined ? Env.session() : undefined,
      terminalHandoff: () => preflight.finish(),
      log: (level, message, tags) => {
        const effect =
          level === "debug"
            ? Effect.logDebug(message, tags)
            : level === "warn"
              ? Effect.logWarning(message, tags)
              : level === "error"
                ? Effect.logError(message, tags)
                : Effect.logInfo(message, tags)
        runFork(effect)
      },
    }).pipe(Effect.provide(LayerNode.compile(Global.node)))
  }),
)

// LocalCode: the launcher passes the installed package version, so a release candidate shows "0.5.44rc6" in the
// footer while the binary itself carries only the base version (it is promoted to the final release unchanged).
function displayVersion() {
  const installed = process.env.LOCALCODE_VERSION ?? ""
  return /^\d+\.\d+\.\d+((a|b|rc)\d+)?$/.test(installed) ? installed : OPENCODE_VERSION
}

function localControl() {
  const url = process.env.LOCALCODE_CONTROL_URL ?? ""
  const token = process.env.LOCALCODE_CONTROL_TOKEN ?? ""
  if (!token || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/?$/.test(url)) return undefined
  return { url, token }
}

function phoneSettings(info: any): RemoteAccess.PhoneSettings {
  const session = info?.session ?? {}
  return {
    sandbox: session.sandbox !== false,
    sandbox_network: session.sandbox_network !== false,
    permissions: session.permissions === "autoaccept" ? "autoaccept" : "prompt",
    disabled_skills: Array.isArray(session.disabled_skills) ? session.disabled_skills : [],
  }
}
