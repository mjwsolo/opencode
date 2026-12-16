type ClientSlashCommand = {
  id: string
  trigger: string
  arguments?: boolean
  type: "builtin" | "custom"
}

export function parseSlashCommand(text: string) {
  if (!text.startsWith("/")) return
  const separator = text.search(/\s/)
  const name = text.slice(1, separator === -1 ? undefined : separator)

  return { name, input: separator === -1 ? "" : text.slice(separator).trim() }
}

export function parseClientSlashCommand(options: readonly ClientSlashCommand[], text: string) {
  const command = parseSlashCommand(text)

  if (!command) return
  // A command without arguments typed whole (its menu closed) runs too, instead of going to the model as a message.
  const option = options.find(
    (item) =>
      item.type === "builtin" && item.trigger === command.name && (item.arguments || command.input === ""),
  )

  if (!option) return

  return {
    id: option.id,
    input: command.input,
  }
}
