/**
 * LocalCode's command menu is an allowlist. The "/" menu (and the palette) lists
 * every command upstream OpenCode registers, so each upstream update added
 * commands nobody chose (/btw, /worktrees, /variant-cycle, ...). Only the names
 * below are offered; a new upstream command stays hidden until it is added here,
 * and tests/e2e checks the menu against this list.
 */
// Minimal on purpose: a command that only opens a setting is left to /settings, and one that repeats another command
// is left to that one. Not offered: /permissions, /themes, /project-context (all in /settings), /thinking (Settings, Thinking), /vision (image support downloads with a vision model, and pasting an image offers it when missing), /speak (ask LocalCode to read something aloud), /help (the footer and Settings say what each key does), /undo (ctrl+x u and the message menu still undo), /status (the footer shows the model and context, /mcps the servers), /show-sidebar (the sidebar shows itself
// when the window is wide enough; ctrl+x b still toggles it), /import (the import row
// in /mcps and /skills), /clear (/new); hidden for now: decisions mode (/decide, /mode) and /diff.
export const LOCALCODE_MENU: ReadonlySet<string> = new Set([
  "bench",
  "cd",
  "compact",
  "exit",
  "export",
  "mcps",
  "models",
  "new",
  "phone",
  "remote",
  "rename",
  "resume",
  "server",
  "settings",
  "skills",
])

type MenuCommand = {
  title?: string
  palette?: boolean
  slash?: { name: string; aliases?: readonly string[]; arguments?: boolean }
}

/** The command's slash names; palette actions without one are named from their title. */
export function menuSlash(command: MenuCommand) {
  if (command.slash) return command.slash
  if (!command.palette || !command.title) return undefined
  return {
    name: command.title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, ""),
    aliases: undefined,
    arguments: undefined,
  }
}

/**
 * Experimental commands: out of the menu until the one "Experimental features" switch is on in /settings
 * (`experimental.enabled` in cli.json). New experimental commands join this list rather than adding switches.
 */
export const EXPERIMENTAL_COMMANDS: ReadonlySet<string> = new Set(["remote"])

/** The names of this command LocalCode offers (empty: not in the menu). */
export function offeredNames(command: MenuCommand, experimental?: Readonly<Record<string, boolean>>): string[] {
  const slash = menuSlash(command)
  if (!slash?.name) return []
  return [slash.name, ...(slash.aliases ?? [])].filter(
    (name) =>
      LOCALCODE_MENU.has(name) && (!EXPERIMENTAL_COMMANDS.has(name) || experimental?.enabled === true),
  )
}
