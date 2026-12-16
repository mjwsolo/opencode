export * as Snapshot from "./snapshot.js"

import { makeLocationNode } from "@opencode/util/effect/app-node"
import path from "path"
import { Clock, Context, Duration, Effect, Fiber, Layer, Option, Schema, Scope } from "effect"
import { FileDiff } from "@opencode/schema/file-diff"
import { FSUtil } from "@opencode/util/fs-util"
import { Git } from "./git.js"
import { Global } from "@opencode/util/global"
import { Location } from "./location.js"
import { AbsolutePath, RelativePath } from "./schema.js"
import { ID } from "@opencode/schema/snapshot"
import { Hash } from "@opencode/util/hash"
import { State } from "./state.js"

export { ID }

export class Error extends Schema.TaggedError<Error>()("Snapshot.Error", {
  operation: Schema.Literals(["capture", "files", "diff", "restore"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

export interface CaptureOptions {
  /**
   * Answer with this service's own last capture when it finished at most this many milliseconds ago, without asking
   * Git again: a step that starts right after the previous one ended starts from the tree that step just captured.
   */
  readonly reuseWithinMs?: number
}

export interface CompareInput {
  readonly from: ID
  readonly to: ID
}

export interface DiffInput extends CompareInput {
  readonly context?: number
  readonly paths?: readonly RelativePath[]
}

export interface RestoreInput {
  /** Paths are relative to the project root. */
  readonly files: ReadonlyMap<RelativePath, ID>
}

export type Editor = {
  configure: (enabled: boolean) => void
}

export interface Interface extends State.Transformable<Editor> {
  /**
   * Capture the current Location-scoped filesystem state as a content-addressed
   * tree. Returns `undefined` when snapshots are disabled, unsupported, or the
   * best-effort capture fails.
   */
  readonly capture: (options?: CaptureOptions) => Effect.Effect<ID | undefined>

  /**
   * List project-relative paths changed between two captured trees without
   * loading file contents or generating patches.
   */
  readonly files: (input: CompareInput) => Effect.Effect<readonly RelativePath[], Error>

  /**
   * Generate structured per-file diffs between two captured trees. `context`
   * controls unchanged lines around each unified diff hunk.
   */
  readonly diff: (input: DiffInput) => Effect.Effect<readonly FileDiff.Info[], Error>

  /**
   * Restore selected project-relative paths from their associated trees. A path
   * absent from its selected tree is removed; paths outside the map are untouched.
   */
  readonly restore: (input: RestoreInput) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Snapshot") {}

/**
 * localcode: a capture shadow-indexes the whole worktree before the first answer. When one takes
 * longer than this, snapshots turn off for the directory instead of minutes of scanning per turn.
 */
export const CAPTURE_BUDGET = Duration.seconds(15)
/**
 * localcode: a directory whose captures keep taking longer than this is too slow to snapshot on every step; after
 * SLOW_CAPTURES_IN_A_ROW such captures in a row (the first capture, which builds the shadow index, does not count),
 * snapshots turn off for it. One slow capture (a cold disk cache) is not enough.
 */
export const SLOW_CAPTURE = Duration.seconds(2)
export const SLOW_CAPTURES_IN_A_ROW = 3

/** localcode writes its runtime logs into the project; they are not the user's file changes. */
const RUNTIME_LOG_EXCLUDE = "**/.localcode-agent/*.log"
export const isRuntimeLog = (file: string) => /(^|\/)\.localcode-agent\/[^/]+\.log$/.test(file)

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const global = yield* Global.Service
    const location = yield* Location.Service
    const lifetime = yield* Scope.Scope
    const state = State.create<{ enabled: boolean }, Editor>({
      name: "snapshot",
      initial: () => ({ enabled: true }),
      editor: (editor) => ({
        configure: (enabled) => {
          editor.enabled = enabled
        },
      }),
    })
    const real = (directory: string) =>
      fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory)))
    // Cache a scope-owned fiber so caller cancellation stops waiting without poisoning shared initialization.
    const repositoryFiber = yield* Effect.cached(
      Effect.gen(function* () {
        const source = yield* git.repo.discover(location.project.directory)
        // localcode: a folder without Git snapshots the opened directory, so undo restores its files too.
        const worktree = AbsolutePath.make(yield* real(source?.worktree ?? location.directory))
        // The filesystem root and the home directory are too large to index before every answer.
        if (worktree === path.parse(worktree).root || worktree === (yield* real(global.home))) return undefined
        const gitDirectory = AbsolutePath.make(
          path.join(global.data, "snapshot", location.project.id, Hash.fast(worktree)),
        )
        const snapshotRepository = (yield* fs.existsSafe(path.join(gitDirectory, "HEAD")))
          ? new Git.Repository({ worktree, gitDirectory, commonDirectory: gitDirectory })
          : yield* git.repo
              .create({ worktree, gitDirectory, seed: source })
              .pipe(Effect.mapError((cause) => failure("capture", cause)))
        yield* excludeRuntimeLogs(gitDirectory)
        return { source, worktree, snapshotRepository }
      }).pipe(Effect.forkIn(lifetime)),
    )
    const repository = repositoryFiber.pipe(Effect.uninterruptible, Effect.flatMap(Fiber.join))

    // The worktree is a real path, so the Location must be one too: a symlinked or junctioned path would fall outside
    // it, and a path in another letter case would become a pathspec that matches nothing.
    const scope = Effect.fnUntraced(function* (worktree: AbsolutePath) {
      const directory = yield* fs
        .realPath(location.directory)
        .pipe(Effect.mapError((cause) => failure("capture", cause)))
      if (!FSUtil.contains(worktree, directory))
        return yield* new Error({ operation: "capture", message: "Location is outside the project" })
      return RelativePath.make(path.relative(worktree, directory).replaceAll("\\", "/") || ".")
    })

    const excludeRuntimeLogs = Effect.fnUntraced(function* (gitDirectory: string) {
      const file = path.join(gitDirectory, "info", "exclude")
      const current = (yield* fs.readFileStringSafe(file).pipe(Effect.orElseSucceed(() => undefined))) ?? ""
      if (current.split("\n").includes(RUNTIME_LOG_EXCLUDE)) return
      yield* fs.ensureDir(path.dirname(file)).pipe(
        Effect.andThen(
          fs.writeFileString(file, `${current}${current === "" || current.endsWith("\n") ? "" : "\n"}${RUNTIME_LOG_EXCLUDE}\n`),
        ),
        Effect.catch((cause) => Effect.logWarning("failed to exclude runtime logs from snapshots", { cause })),
      )
    })

    let overBudget = false
    const enabled = () => !overBudget && state.get().enabled
    let last: { readonly id: ID; readonly at: number } | undefined
    let measured = 0
    let slowInARow = 0
    const measure = Effect.fnUntraced(function* (millis: number) {
      // The first capture builds the shadow index; only later ones say how slow every step will be.
      if (measured++ === 0) return
      slowInARow = millis > Duration.toMillis(SLOW_CAPTURE) ? slowInARow + 1 : 0
      if (slowInARow < SLOW_CAPTURES_IN_A_ROW) return
      overBudget = true
      yield* Effect.logWarning("snapshot captures are consistently slow; undo/diff snapshots disabled for this directory", {
        directory: location.directory,
        lastCaptureMs: millis,
      })
    })
    const unavailable = (operation: Error["operation"]) =>
      new Error({ operation, message: "Snapshots are disabled for this directory" })

    // `objects.pack` takes a cross-process lock, so a run that outlasts the interval never overlaps the next.
    let lastPackCheck = Number.NEGATIVE_INFINITY
    const packWhenDue = Effect.fnUntraced(function* (repository: Git.Repository) {
      const now = yield* Clock.currentTimeMillis
      if (now - lastPackCheck < 10 * 60 * 1000) return
      lastPackCheck = now
      yield* git.objects.pack(repository).pipe(
        Effect.catch((cause) => Effect.logWarning("failed to pack snapshot objects", { cause })),
        Effect.forkIn(lifetime),
      )
    })

    const capture = Effect.fn("Snapshot.capture")(function* (options?: CaptureOptions) {
      if (!enabled()) return undefined
      const startedAt = yield* Clock.currentTimeMillis
      if (options?.reuseWithinMs !== undefined && last && startedAt - last.at <= options.reuseWithinMs) {
        yield* Effect.annotateCurrentSpan("opencode.snapshot.reused", true)
        return last.id
      }
      return yield* Effect.gen(function* () {
        const repo = yield* repository
        if (!repo) return undefined
        const tree = yield* git.tree.capture({
          repository: repo.snapshotRepository,
          scopes: [yield* scope(repo.worktree)],
          ignores: repo.source,
          maximumUntrackedFileBytes: 2 * 1024 * 1024,
        })
        yield* packWhenDue(repo.snapshotRepository)
        const id = ID.make(tree)
        const finishedAt = yield* Clock.currentTimeMillis
        last = { id, at: finishedAt }
        yield* measure(finishedAt - startedAt)
        return id
      }).pipe(
        Effect.timeoutOption(CAPTURE_BUDGET),
        Effect.flatMap((result) => {
          if (Option.isSome(result)) return Effect.succeed(result.value)
          overBudget = true
          return Effect.logWarning(
            "snapshot capture exceeded its time budget; undo/diff snapshots disabled for this directory",
            { directory: location.directory, budgetSeconds: Duration.toSeconds(CAPTURE_BUDGET) },
          ).pipe(Effect.as(undefined))
        }),
        Effect.catch((cause) => Effect.logWarning("failed to capture snapshot", { cause }).pipe(Effect.as(undefined))),
      )
    })

    const comparison = Effect.fnUntraced(function* (operation: "files" | "diff", input: CompareInput) {
      const repo = yield* repository.pipe(Effect.mapError((cause) => failure(operation, cause)))
      if (!repo) return yield* unavailable(operation)
      return {
        // A folder without Git answers ignore questions from its own snapshot repository.
        source: repo.source ?? repo.snapshotRepository,
        repository: repo.snapshotRepository,
        from: Git.TreeID.make(input.from),
        to: Git.TreeID.make(input.to),
      }
    })

    // Snapshots track every scoped file; the source repository's ignore rules decide what callers see.
    const ignored = Effect.fnUntraced(function* (
      operation: "files" | "diff",
      source: Git.Repository,
      paths: readonly RelativePath[],
    ) {
      return yield* git.index
        .ignored({ repository: source, paths })
        .pipe(Effect.mapError((cause) => failure(operation, cause)))
    })

    const files = Effect.fn("Snapshot.files")(function* (input: CompareInput) {
      const compared = yield* comparison("files", input)
      const changed = yield* git.tree
        .files({ repository: compared.repository, from: compared.from, to: compared.to })
        .pipe(Effect.mapError((cause) => failure("files", cause)))
      if (changed.length === 0) return []
      const skipped = yield* ignored("files", compared.source, changed)
      return changed.filter((file) => !skipped.has(file) && !isRuntimeLog(file))
    })

    const diff = Effect.fn("Snapshot.diff")(function* (input: DiffInput) {
      if (input.paths?.length === 0) return []
      const compared = yield* comparison("diff", input)
      // Only an explicit selection becomes a pathspec; ignored paths are dropped from the result instead.
      const diffs = yield* git.tree
        .diff({
          repository: compared.repository,
          from: compared.from,
          to: compared.to,
          context: input.context,
          paths: input.paths,
        })
        .pipe(Effect.mapError((cause) => failure("diff", cause)))
      if (diffs.length === 0) return []
      const paths = diffs.map((file) => RelativePath.make(file.file))
      const skipped = yield* ignored("diff", compared.source, paths)
      return diffs.filter((file, index) => !skipped.has(paths[index]!) && !isRuntimeLog(file.file))
    })

    const plan = Effect.fnUntraced(function* (worktree: AbsolutePath, input: RestoreInput) {
      const files = new Map<RelativePath, Git.TreeID>()
      for (const [file, snapshot] of input.files) {
        const absolute = path.resolve(worktree, file)
        if (!FSUtil.contains(worktree, absolute))
          return yield* new Error({ operation: "restore", message: `Path escapes the project: ${file}` })
        files.set(file, Git.TreeID.make(snapshot))
      }
      return files
    })

    const restore = Effect.fn("Snapshot.restore")(function* (input: RestoreInput) {
      if (!enabled()) return yield* new Error({ operation: "restore", message: "Snapshots are disabled" })
      const repo = yield* repository.pipe(Effect.mapError((cause) => failure("restore", cause)))
      if (!repo) return yield* unavailable("restore")
      yield* git.tree
        .restore({ repository: repo.snapshotRepository, files: yield* plan(repo.worktree, input) })
        .pipe(Effect.mapError((cause) => failure("restore", cause)))
    })

    return Service.of({ transform: state.transform, reload: state.reload, capture, files, diff, restore })
  }).pipe(Effect.withSpan("Snapshot.boot")),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [FSUtil.node, Git.node, Global.node, Location.node],
})

export const noopLayer = Layer.succeed(
  Service,
  Service.of({
    transform: () => Effect.succeed({ dispose: Effect.void }),
    reload: () => Effect.void,
    capture: () => Effect.undefined,
    files: () => Effect.succeed([]),
    diff: () => Effect.succeed([]),
    restore: () => Effect.void,
  }),
)

function failure(operation: Error["operation"], cause: unknown) {
  if (cause instanceof Error && cause.operation === operation) return cause
  return new Error({
    operation,
    message: cause instanceof globalThis.Error ? cause.message : String(cause),
    cause,
  })
}
