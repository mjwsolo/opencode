import { createEffect, createMemo, createSignal, Show } from "solid-js"
import { useData } from "../context/data"
import { useClient } from "../context/client"
import { pipe, sortBy } from "remeda"
import { DialogSelect } from "../ui/dialog-select"
import { useDialog } from "../ui/dialog"
import { useTheme } from "../context/theme"
import { TextAttributes } from "@opentui/core"
import type { McpServer } from "@opencode/client"
import { useToast } from "../ui/toast"
import { DialogErrorDetails } from "./dialog-error-details"
import { DialogIntegration } from "./dialog-integration"
import { useLocation } from "../context/location"
import { setEnabled, userConfigFile } from "../util/mcp-config"
import { DialogImport } from "./localcode-import"
import { DialogMarketplace } from "./localcode-marketplace"

export const MCP_HINT = "Add your own: localcode mcp add <name> -- <command>"

/** The last row of /mcps: bring servers over from other agents (opens the /import dialog). */
export const IMPORT_ROW = "__import__"
export const IMPORT_TITLE = "+ Import from Claude Code, Codex or Cursor"
export const BROWSE_ROW = "__browse__"
export const BROWSE_TITLE = "+ Browse the marketplace"

function statusError(status: McpServer["status"]) {
  if (status.status === "failed" || status.status === "needs_auth") return status.error
  return undefined
}

function Status(props: { status: McpServer["status"]; loading: boolean }) {
  if (props.loading || props.status.status === "pending") {
    return <>Connecting …</>
  }
  if (props.status.status === "connected") {
    return <span style={{ attributes: TextAttributes.BOLD }}>Connected ✓</span>
  }
  if (props.status.status === "failed") {
    return <>Failed !</>
  }
  if (props.status.status === "needs_auth") {
    return <>Sign in required →</>
  }
  return <>Disabled ○</>
}

export function DialogMcp(props: { initialServer?: string; details?: boolean } = {}) {
  const data = useData()
  const dialog = useDialog()
  const client = useClient()
  const location = useLocation()
  const toast = useToast()
  const theme = useTheme().surface("dialog")
  const current = () => location.ref ?? data.location.default()
  const servers = createMemo(() =>
    pipe(
      data.location.mcp.server.list(current()) ?? [],
      sortBy((server) => server.name),
    ),
  )
  const initial = props.initialServer ? servers().find((server) => server.name === props.initialServer) : undefined
  const [focused, setFocused] = createSignal<string | undefined>(props.initialServer)
  const [detail, setDetail] = createSignal<McpServer | undefined>(
    props.details && initial?.status.status === "failed" ? initial : undefined,
  )
  const [loading, setLoading] = createSignal<ReadonlySet<string>>(new Set())

  const statusColor = (status: McpServer["status"]) => {
    if (status.status === "connected") return theme.text.feedback.success.base
    if (status.status === "failed") return theme.text.feedback.error.base
    if (status.status === "needs_auth") return theme.text.feedback.warning.base
    return theme.text.muted
  }

  createEffect(() => {
    if (focused()) return
    const first = servers()[0]
    if (first) setFocused(first.name)
  })

  const options = createMemo(() => {
    const loadingMcp = loading()
    const importRow = { value: IMPORT_ROW, title: IMPORT_TITLE, description: "", footer: <></>, footerColor: theme.text.muted }
    return [...servers().map((server) => {
      const pending = loadingMcp.has(server.name) || server.status.status === "pending"
      return {
        value: server.name,
        title: server.name,
        description: "",
        footer: <Status status={server.status} loading={pending} />,
        footerColor: pending ? theme.text.muted : statusColor(server.status),
      }
    }), { value: BROWSE_ROW, title: BROWSE_TITLE, description: "", footer: <></>, footerColor: theme.text.muted }, importRow]
  })

  const focusedServer = createMemo(() => servers().find((server) => server.name === focused()))

  const toggleTitle = createMemo(() => {
    const status = focusedServer()?.status.status
    if (status === "connected") return "disconnect"
    if (status === "failed") return "retry"
    if (status === "needs_auth") return "sign in"
    return "connect"
  })

  const focusedError = createMemo(() => {
    const server = focusedServer()
    // Enter starts sign-in for auth-gated integrations instead of showing the auth reason
    if (server?.status.status === "needs_auth" && server.integrationID) return undefined
    return server ? statusError(server.status) : undefined
  })

  const select = (name: string | undefined) => {
    if (name === BROWSE_ROW) {
      dialog.replace(() => <DialogMarketplace />)
      return
    }
    if (name === IMPORT_ROW) {
      dialog.replace(() => <DialogImport />)
      return
    }
    const server = servers().find((entry) => entry.name === name)
    if (!server) return
    if (server.status.status === "needs_auth" && server.integrationID) {
      dialog.replace(() => (
        <DialogIntegration
          integrationID={server.integrationID}
          autoConnect
          onConnected={() => dialog.replace(() => <DialogMcp initialServer={server.name} />)}
        />
      ))
      return
    }
    if (!statusError(server.status)) return
    setDetail(server)
  }

  // Auth-gated servers enter the integration flow; other inactive states retry the connection.
  // The mcp.status.changed event refreshes the list, so no manual sync is needed.
  const toggle = (name: string) => {
    if (loading().has(name)) return
    const server = servers().find((entry) => entry.name === name)
    if (!server || server.status.status === "pending") return
    if (server.status.status === "needs_auth" && server.integrationID) {
      select(name)
      return
    }
    setLoading((prev) => new Set(prev).add(name))
    const target = current()
    const input = { server: name, location: { directory: target.directory } }
    // Persist the choice for servers kept in the user config so it survives a restart.
    // Servers declared by a project config are toggled for this session only.
    try {
      setEnabled(userConfigFile(), name, server.status.status !== "connected")
    } catch (error) {
      toast.error(error)
    }
    const call =
      server.status.status === "connected"
        ? client.api.experimental.mcp.disconnect(input)
        : client.api.experimental.mcp.connect(input)
    void call.catch(toast.error).finally(() =>
      setLoading((prev) => {
        const next = new Set(prev)
        next.delete(name)
        return next
      }),
    )
  }

  return (
    <box>
      <Show
        when={detail()}
        fallback={
          <>
            <DialogSelect
              title="MCP servers"
              searchInTitle
              titlePlaceholder="Search MCP servers"
              options={options()}
              preserveSelection
              focusTarget={props.initialServer}
              onMove={(option) => setFocused(option.value as string)}
              onSelect={(option) => select(option.value as string)}
              actions={[
                {
                  title: toggleTitle(),
                  command: "dialog.mcp.toggle",
                  onTrigger: (option) => {
                    setFocused(option.value as string)
                    toggle(option.value as string)
                  },
                },
              ]}
              footerHints={focusedError() ? [{ title: "view error", label: "enter", group: "primary" }] : []}
            />
            <box paddingLeft={4} paddingRight={4} paddingBottom={1}>
              <text fg={theme.text.muted} wrapMode="word">
                {MCP_HINT}
              </text>
            </box>
          </>
        }
      >
        {(server) => (
          <DialogErrorDetails
            title={`MCP server: ${server().name}`}
            error={statusError(server().status) ?? "Unknown MCP connection error"}
            context={`Status: ${server().status.status}\nConfiguration: mcp.servers.${server().name}${
              server().integrationID ? `\nIntegration: ${server().integrationID}` : ""
            }`}
            onBack={() => {
              setDetail(undefined)
              dialog.setSize("medium")
            }}
          />
        )}
      </Show>
    </box>
  )
}
