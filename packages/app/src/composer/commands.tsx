import { useCommand, type CommandOption } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import { useLocal, type ModelSelection } from "@/providers/models/selection"
import { useDialog } from "@opencode/ui/context/dialog"
import { useSessionLayout } from "@/session/session-layout"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { showToast } from "@/shell/notifications/toast"
import { toaster } from "@opencode/ui/toast"
import { createConfigReloadState, transitionConfigReload, type ConfigReloadEvent } from "@/composer/reload-machine"
import { createEffect, createResource, untrack } from "solid-js"
import { isThinking, levelToApply, setThinkingSetting, thinkingLevel, thinkingSetting } from "@/localcode/thinking"
import { useSettingsDialog } from "@/settings/command"
import { PHONE_MENU } from "@/localcode/menu"

const withCategory = (category: string) => {
  return (option: Omit<CommandOption, "category">): CommandOption => ({
    ...option,
    category,
  })
}

export const useComposerCommands = (input: { model?: ModelSelection } = {}) => {
  const command = useCommand()
  const dialog = useDialog()
  const language = useLanguage()
  const local = useLocal()
  const workspace = useWorkspaceLocation()
  const { params } = useSessionLayout()
  const sdk = useServerSDK()
  const openSettings = useSettingsDialog()
  const model = input.model ?? local.model
  const modelCommand = withCategory(language.t("command.category.model"))
  const agentCommand = withCategory(language.t("command.category.agent"))
  const serverCommand = withCategory(language.t("command.category.server"))

  // Mirrors the TUI's `/reload`. The server rebuilds every loaded location and announces the changed agents,
  // commands, models and skills, so the data layer refreshes them without restarting the app.
  // The result still reports after this composer unmounts: toasts are app-wide.
  let reloadState = createConfigReloadState()
  let reloadToast: number | undefined

  const reloadConfig = (event: ConfigReloadEvent) => {
    const next = transitionConfigReload(reloadState, event)
    reloadState = next.state
    next.effects.forEach((effect) => {
      if (effect.type === "reload.run")
        return void sdk.api.location.reload().then(
          () => reloadConfig({ type: "reload.succeeded", attempt: effect.attempt }),
          (cause: unknown) => reloadConfig({ type: "reload.failed", attempt: effect.attempt, cause }),
        )

      if (effect.type === "toast.pending.show")
        return void (reloadToast = showToast({
          variant: "loading",
          title: language.t("command.config.reload.pending"),
          persistent: true,
        }))

      if (effect.type === "toast.pending.dismiss") {
        if (reloadToast !== undefined) toaster.dismiss(reloadToast)
        reloadToast = undefined

        return
      }

      if (effect.type === "toast.succeeded")
        return void showToast({ variant: "success", title: language.t("command.config.reload.done") })

      showToast({
        variant: "error",
        title: language.t("command.config.reload.failed"),
        description: formatServerError(effect.cause, language.t),
      })
    })
  }

  // LocalCode's own model, image support and benchmark screens, on the phone (behind /remote) only.
  const [localcode] = createResource(() => import("@/localcode/sheet").then((m) => m.localcodeAvailable()))
  const openLocalCode = (start: "models" | "vision" | "bench" | "server") =>
    void import("@/localcode/sheet").then(({ DialogLocalCode }) =>
      dialog.show(() => <DialogLocalCode model={model} start={start} />),
    )

  // Settings > Thinking, as on the Mac: read from the Mac's settings, and LocalCode's model uses its nearest level.
  // A level picked by hand stays until the setting changes or another model loads.
  createEffect(() => {
    if (!localcode() || thinkingSetting() !== undefined) return
    void import("@/localcode/sheet")
      .then(({ getSettings }) => getSettings())
      .then((s) => setThinkingSetting(s.reasoning ?? "off"), () => setThinkingSetting("off"))
  })
  createEffect(() => {
    const current = model.current()
    if (!localcode() || current?.provider.id !== "localcode") return
    const next = levelToApply(thinkingSetting(), current.id, model.variant.list())
    if (next && untrack(() => model.variant.current()) !== next.level) model.variant.set(next.level)
  })

  // On the phone the one model screen is LocalCode's: it can switch and download, the generic list cannot.
  const chooseModel = () => {
    if (localcode()) return openLocalCode("models")
    void dialog.show(() => <DialogSelectModel model={model} />)
  }

  command.register("composer", () => [
    modelCommand({
      id: "model.choose",
      title: language.t("command.model.choose"),
      description: language.t("command.model.choose.description"),
      keybind: "mod+'",
      // /models is the phone's name for the same screen; listing both read as two different things.
      slash: localcode() ? undefined : "model",
      onSelect: chooseModel,
    }),
    modelCommand({
      id: "model.variant.cycle",
      title: language.t("command.model.variant.cycle"),
      description: language.t("command.model.variant.cycle.description"),
      keybind: "shift+mod+d",
      onSelect: () => model.variant.cycle(),
    }),
    // LocalCode: no usage screen (upstream's showed OpenCode Go allowances and Console budgets).
    // LocalCode: no /connect; models run on this Mac, there are no cloud providers to sign in to.
    modelCommand({
      id: "localcode.models",
      title: "Models",
      description: "Switch or download a model on your Mac",
      slash: "models",
      disabled: !localcode(),
      onSelect: () => openLocalCode("models"),
    }),
    // Inside a chat /mcps comes from the session's commands; before one, the same screen opens from here, as on the Mac.
    modelCommand({
      id: "localcode.mcps",
      title: language.t("command.mcp.toggle"),
      description: "Turn MCP servers on or off, import",
      slash: "mcps",
      disabled: !!params.id,
      onSelect: () =>
        void import("@/providers/connect/mcp-dialog").then(({ DialogMcp }) =>
          dialog.show(() => <DialogMcp directory={workspace().directory} />),
        ),
    }),
    // /thinking: turns this model's thinking on (at the Settings level, else medium) or off. Settings > Thinking sets
    // it for every model; the composer's level menu picks an exact level.
    modelCommand({
      id: "localcode.thinking",
      title: isThinking(model.variant.current()) ? "Turn thinking off" : "Turn thinking on",
      description: "Thinking is slower and shows its reasoning",
      slash: "thinking",
      disabled: !model.variant.list().some(isThinking),
      onSelect: () => {
        const on = isThinking(model.variant.current())
        const setting = thinkingSetting()
        model.variant.set(thinkingLevel(on ? "off" : setting && setting !== "off" ? setting : "medium", model.variant.list()))
        showToast({ title: on ? "Thinking off" : "Thinking on: slower, shows reasoning" })
      },
    }),
    modelCommand({
      id: "localcode.cd",
      title: "Change folder",
      description: "Move this chat to another folder on the Mac",
      slash: "cd",
      // As on the Mac, `/cd <folder>` moves the chat at once; `/cd` alone opens the screen to type one.
      slashArguments: true,
      onSelect: (_source, folder) => {
        const directory = folder?.trim()
        if (directory && params.id)
          return void sdk.api.session
            .move({ sessionID: params.id, directory })
            .catch((cause: unknown) =>
              showToast({ variant: "error", title: "Failed to change directory", description: formatServerError(cause, language.t) }),
            )
        void import("@/localcode/cd").then(({ DialogCd }) =>
          dialog.show(() => (
            <DialogCd
              directory={workspace().directory}
              move={
                params.id
                  ? (directory) => sdk.api.session.move({ sessionID: params.id!, directory })
                  : undefined
              }
            />
          )),
        )
      },
    }),
    modelCommand({
      id: "localcode.server",
      title: "Model server",
      description: "Status, speed, start or stop, API port",
      slash: "server",
      disabled: !localcode(),
      onSelect: () => openLocalCode("server"),
    }),
    modelCommand({
      id: "localcode.skills",
      title: "Skills",
      description: "Switch skills on or off, import from other agents",
      slash: "skills",
      onSelect: () => void import("@/localcode/skills").then(({ DialogSkills }) => dialog.show(() => <DialogSkills />)),
    }),
    modelCommand({
      id: "localcode.plugins",
      title: "Plugins",
      description: "Computer use: install, switch on or off, permissions",
      slash: "plugins",
      disabled: !localcode(),
      onSelect: () =>
        void import("@/localcode/plugins-dialog").then(({ DialogPlugins }) => dialog.show(() => <DialogPlugins />)),
    }),
    modelCommand({
      id: "localcode.bench",
      title: "Benchmark",
      description: "Measure the loaded model's speed",
      slash: "bench",
      disabled: !localcode(),
      onSelect: () => openLocalCode("bench"),
    }),
    // /settings and /permissions, as on the Mac: Settings holds LocalCode's rows (thinking, permissions, sandbox,
    // project context, experimental features); /permissions is its Ask or Auto accept choice on its own.
    serverCommand({
      id: "localcode.settings",
      title: "Open settings",
      description: "Thinking, permissions, sandbox, project context",
      slash: "settings",
      onSelect: () => openSettings(),
    }),
    serverCommand({
      id: "localcode.permissions",
      title: "Permission preferences",
      description: "Ask, or auto accept routine project requests",
      slash: "permissions",
      disabled: !localcode(),
      onSelect: () =>
        void import("@/localcode/permissions").then(({ DialogPermissions }) => dialog.show(() => <DialogPermissions />)),
    }),
    // /resume (the Mac's /sessions): the chats on the Mac, most recent first.
    serverCommand({
      id: "localcode.resume",
      title: "Switch session",
      description: "Open another chat",
      slash: "resume",
      onSelect: () =>
        void import("@/shell/commands/session-search").then(({ DialogSessionSearch }) =>
          dialog.show(() => <DialogSessionSearch />),
        ),
    }),
    // On the Mac, Settings > Project context: LOCALCODE.md, the instructions the agent reads in this project.
    serverCommand({
      id: "localcode.project-context",
      title: "Edit project context",
      description: "LOCALCODE.md: instructions the agent reads in this project",
      slash: "project-context",
      disabled: !localcode(),
      onSelect: () =>
        void import("@/localcode/project-context").then(({ DialogProjectContext, projectContextApi }) =>
          dialog.show(() => (
            <DialogProjectContext
              directory={workspace().directory}
              api={projectContextApi(sdk.api as Parameters<typeof projectContextApi>[0])}
            />
          )),
        ),
    }),
    // The Mac's help is its keys; the phone's is what each / command does, and what works only on the Mac.
    serverCommand({
      id: "localcode.help",
      title: "Help",
      description: "What each command does",
      slash: "help",
      onSelect: () =>
        void import("@/localcode/help").then(({ DialogHelp }) =>
          dialog.show(() => (
            <DialogHelp
              commands={command.options
                .filter((item) => !item.disabled && item.slash && PHONE_MENU.has(item.slash))
                .map((item) => ({ slash: item.slash!, title: item.title, description: item.description }))}
              macOnly={["exit", "remote", "speak", "terminal"].map((name) => `/${name}`)}
            />
          )),
        ),
    }),
    serverCommand({
      id: "config.reload",
      title: language.t("command.config.reload"),
      description: language.t("command.config.reload.description"),
      slash: "reload",
      onSelect: () => reloadConfig({ type: "reload.requested" }),
    }),
    agentCommand({
      id: "agent.cycle",
      title: language.t("command.agent.cycle"),
      description: language.t("command.agent.cycle.description"),
      keybind: "mod+.",
      slash: "agent",
      disabled: !local.agent.visible(),
      onSelect: () => local.agent.move(1),
    }),
    agentCommand({
      id: "agent.cycle.reverse",
      title: language.t("command.agent.cycle.reverse"),
      description: language.t("command.agent.cycle.reverse.description"),
      keybind: "shift+mod+.",
      disabled: !local.agent.visible(),
      onSelect: () => local.agent.move(-1),
    }),
  ])
}
