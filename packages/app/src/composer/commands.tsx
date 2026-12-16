import { useCommand, type CommandOption } from "@/shell/commands/command"
import { useLanguage } from "@/runtime/i18n/language"
import { DialogSelectModel } from "@/providers/models/select-dialog"
import { useLocal, type ModelSelection } from "@/providers/models/selection"
import { useDialog } from "@opencode/ui/context/dialog"
import { useSessionLayout } from "@/session/session-layout"
import { useWorkspaceLocation } from "@/workspaces/location"
import { useData } from "@/runtime/server/current"
import { useServerSDK } from "@/runtime/server/client"
import { formatServerError } from "@/runtime/server/errors"
import { showToast } from "@/shell/notifications/toast"
import { toaster } from "@opencode/ui/toast"
import { createConfigReloadState, transitionConfigReload, type ConfigReloadEvent } from "@/composer/reload-machine"
import { createEffect, createResource, untrack } from "solid-js"
import { isThinking, levelToApply, setThinkingSetting, thinkingLevel, thinkingSetting } from "@/localcode/thinking"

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
  const data = useData()
  const sdk = useServerSDK()
  const model = input.model ?? local.model
  const modelCommand = withCategory(language.t("command.category.model"))
  const agentCommand = withCategory(language.t("command.category.agent"))
  const viewCommand = withCategory(language.t("command.category.view"))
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

  const viewUsage = async () => {
    const { DialogUsage } = await import("@/usage/dialog")
    const current = model.current()

    // Console refuses with 402 only when the workspace can't pay, which the dialog explains.
    const last = params.id
      ? data.session.message.list(params.id)?.findLast((message) => message.type === "assistant")
      : undefined

    void dialog.show(() => (
      <DialogUsage
        location={workspace().ref}
        model={current && { providerID: current.provider.id, modelID: current.id, name: current.name }}
        credits={last?.type === "assistant" && last.error?.status === 402}
        onSwitchModel={chooseModel}
      />
    ))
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
    viewCommand({
      id: "usage.view",
      title: language.t("command.usage.view"),
      description: language.t("command.usage.view.description"),
      onSelect: () => void viewUsage(),
    }),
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
      onSelect: () =>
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
        ),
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
      id: "localcode.bench",
      title: "Benchmark",
      description: "Measure the loaded model's speed",
      slash: "bench",
      disabled: !localcode(),
      onSelect: () => openLocalCode("bench"),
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
