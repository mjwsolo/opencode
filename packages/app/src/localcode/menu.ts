/**
 * The phone's / menu matches LocalCode's on the Mac (packages/tui/src/util/localcode-menu.ts): the same short list,
 * minus what only makes sense at the Mac's keyboard (/exit, /remote, /help). Commands that only open a setting or
 * repeat another command are left to Settings or that command, as on the Mac.
 */
export const PHONE_MENU: ReadonlySet<string> = new Set([
  "bench",
  "cd",
  "compact",
  "export",
  "mcps",
  "models",
  "new",
  "server",
  "skills",
])

/** Server commands hidden as on the Mac: /init is Settings > Project context there. */
export const HIDDEN_SERVER_COMMANDS: ReadonlySet<string> = new Set(["init"])
