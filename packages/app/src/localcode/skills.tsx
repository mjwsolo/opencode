// /skills on the phone, as on the Mac: the skills this project can use, where each comes from and what it costs the
// model every turn. Tapping one switches it on or off (the same settings file as the Mac), and the import row brings in
// skills from Claude Code, Codex and Cursor. A skill is used by typing @ and its name in a message.
import { Button } from "@opencode/ui/button"
import { useDialog } from "@opencode/ui/context/dialog"
import { Dialog, DialogBody, DialogHeader, DialogTitleGroup } from "@opencode/ui/dialog"
import { createSignal, For, Show } from "solid-js"
import { useData } from "@/runtime/server/current"
import { useWorkspaceLocation } from "@/workspaces/location"
import { load } from "./load"

export function skillSource(file: string) {
  const dir = file.replace(/\/SKILL\.md$/i, "")
  if (dir.startsWith("skill://") || dir.includes("/localcode/agent_skills/")) return "built in"
  if (dir.includes("/.localcode-agent/skills/")) return "project"
  if (dir.includes("/localcode-agent/skills/")) return "user"
  if (dir.includes("/.agents/skills/")) return "shared (~/.agents)"
  return "other"
}

const tokens = (description: string | undefined) =>
  Math.ceil((description?.replace(/\s+/g, " ").trim().length ?? 0) / 4)

export function DialogSkills() {
  const dialog = useDialog()
  const data = useData()
  const workspace = useWorkspaceLocation()
  const location = () => ({ directory: workspace().directory })
  const [skills] = load(async () => {
    await data.location.skill.sync(location()).catch(() => undefined)
    return [...(data.location.skill.list(location()) ?? [])].sort((a, b) => a.id.localeCompare(b.id))
  })
  const [off, setOff] = createSignal<string[]>()
  const [error, setError] = createSignal("")
  void import("./sheet").then(({ getSettings, localcodeAvailable }) =>
    localcodeAvailable().then((ok) => {
      if (ok) void getSettings().then((s) => setOff(s.disabled_skills), () => undefined)
    }),
  )
  const toggle = (id: string) => {
    const list = off()
    if (!list) return
    const next = list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
    void import("./sheet").then(({ setSettings }) =>
      setSettings({ disabled_skills: next }).then(
        (s) => setOff(s.disabled_skills),
        (e) => setError(e instanceof Error ? e.message : String(e)),
      ),
    )
  }
  const openImport = () =>
    void import("./sheet").then(({ DialogLocalCode }) => dialog.show(() => <DialogLocalCode start="import" importKind="skill" />))

  return (
    <Dialog size="large" fit>
      <DialogHeader>
        <DialogTitleGroup title="Skills" description="Tap to switch on or off. Use one by typing @ and its name." />
      </DialogHeader>
      <DialogBody>
        <div data-component="localcode-skills" class="flex flex-col px-4 pb-4 text-[14px] leading-5">
          <Show when={error()}>
            <span class="pb-2 text-v2-text-feedback-danger-base">{error()}</span>
          </Show>
          <Show when={!skills.loading} fallback={<span class="text-v2-text-text-muted">Loading…</span>}>
            <For each={skills() ?? []} fallback={<span class="text-v2-text-text-muted">No skills in this project.</span>}>
              {(skill) => (
                <button
                  type="button"
                  role="switch"
                  aria-checked={!off()?.includes(skill.id)}
                  data-action="localcode-skill"
                  disabled={off() === undefined}
                  class="flex flex-col gap-0.5 border-b border-v2-border-border-muted px-1 py-2 text-start"
                  onClick={() => toggle(skill.id)}
                >
                  <span class="flex items-center gap-2">
                    <span class="min-w-0 flex-1 truncate text-v2-text-text-base" classList={{ "opacity-50": off()?.includes(skill.id) }}>
                      {skill.id}
                    </span>
                    <span class="shrink-0 text-[13px] text-v2-text-text-muted">
                      {skillSource(skill.path)} · ~{tokens(skill.description)} tok
                    </span>
                    <Show when={off() !== undefined}>
                      <span data-slot="localcode-skill-state" class="w-8 shrink-0 text-end text-[13px] text-v2-text-text-muted">
                        {off()!.includes(skill.id) ? "Off" : "On"}
                      </span>
                    </Show>
                  </span>
                  <Show when={skill.description}>
                    <span class="line-clamp-2 text-[13px] text-v2-text-text-muted">{skill.description}</span>
                  </Show>
                </button>
              )}
            </For>
            <Show when={off() !== undefined}>
              <Button variant="ghost" class="mt-2 w-full !h-10 !justify-start" icon="download" onClick={openImport}>
                Import skills from Claude Code, Codex or Cursor
              </Button>
            </Show>
          </Show>
        </div>
      </DialogBody>
    </Dialog>
  )
}
