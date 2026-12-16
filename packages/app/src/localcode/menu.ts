/**
 * The phone's / menu matches LocalCode's on the Mac (packages/tui/src/util/localcode-menu.ts): the same short list,
 * minus what only works at the Mac itself (/exit, /remote). Commands that only open a setting or repeat another
 * command are left to Settings or that command, as on the Mac.
 */
export const MAC_MENU: ReadonlySet<string> = new Set([
  "bench",
  "cd",
  "compact",
  "export",
  "mcps",
  "models",
  "new",
  "permissions",
  "plugins",
  "rename",
  "resume",
  "server",
  "settings",
  "skills",
])

/**
 * What the Mac does with a key and the phone has no key for: undo and redo (ctrl+x u, ctrl+x r), thinking on or off,
 * switching agent (Tab), the project's LOCALCODE.md and the list of keys (help). Same names as the Mac's commands.
 */
export const PHONE_ONLY: ReadonlySet<string> = new Set(["agent", "help", "project-context", "redo", "thinking", "undo"])

export const PHONE_MENU: ReadonlySet<string> = new Set([...MAC_MENU, ...PHONE_ONLY])

/** Server commands hidden as on the Mac: /init is Settings > Project context there. */
export const HIDDEN_SERVER_COMMANDS: ReadonlySet<string> = new Set(["init"])

/**
 * Mac commands that need the Mac itself (its window, speakers or the pairing code on its screen). Typed on the phone
 * they say so instead of going to the model as a message.
 */
export const MAC_ONLY: Readonly<Record<string, string>> = {
  exit: "/exit closes LocalCode on the Mac. On the phone, just close this page.",
  quit: "/quit closes LocalCode on the Mac. On the phone, just close this page.",
  q: "/q closes LocalCode on the Mac. On the phone, just close this page.",
  remote: "/remote sets up phone access and shows the pairing code on the Mac's screen. Open it there.",
  speak: "Reading aloud plays on the Mac's speakers, so it works only there.",
  say: "Reading aloud plays on the Mac's speakers, so it works only there.",
  terminal: "The terminal opens in the Mac's window, so it works only there.",
  restart: "Restarting LocalCode works only on the Mac.",
  themes: "Themes on the phone are in Settings, under Appearance.",
}

/** The phone's message for a Mac-only command, or undefined when the name is not one. */
export function macOnlyNotice(name: string) {
  return Object.hasOwn(MAC_ONLY, name) ? MAC_ONLY[name] : undefined
}
