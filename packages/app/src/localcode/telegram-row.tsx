// Telegram, as `localcode telegram setup` on the Mac: paste the bot token from @BotFather, then send the pairing
// code to the bot. The token goes to the Mac once and is never shown again. Experimental, like Computer use.
import { Button } from "@opencode/ui/button"
import { createSignal, onCleanup, Show } from "solid-js"
import { SettingsRow } from "@/settings/row"

type Status = { configured: boolean; bot_username: string | null; paired: boolean; pair_code?: string | null }

async function call<T>(path: string, body?: unknown): Promise<T> {
  const res = await fetch(`/localcode/telegram/${path}`, {
    method: body === undefined ? "GET" : "POST",
    credentials: "same-origin",
    cache: "no-store",
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = (await res.json().catch(() => ({}))) as T & { error?: string }
  if (!res.ok) throw new Error(data.error || "The Mac didn't answer. Try again.")
  return data
}

export function TelegramRow(props: { onError: (text: string) => void }) {
  const [status, setStatus] = createSignal<Status>()
  const [token, setToken] = createSignal("")
  const [busy, setBusy] = createSignal(false)
  const read = () => call<Status>("status").then(setStatus, (e) => props.onError(e.message))
  void read()
  // Notice the pairing as soon as the code is sent from Telegram.
  const timer = setInterval(() => {
    if (status()?.configured && !status()?.paired) void read()
  }, 3000)
  onCleanup(() => clearInterval(timer))
  const run = async (step: () => Promise<unknown>) => {
    if (busy()) return
    setBusy(true)
    props.onError("")
    try {
      await step()
      await read()
    } catch (e) {
      props.onError(e instanceof Error ? e.message : String(e))
    } finally {
      setBusy(false)
    }
  }
  const save = () =>
    run(async () => {
      await call("setup", { token: token().trim() })
      setToken("")
    })
  const description = () => {
    const s = status()
    if (!s) return "Chat with LocalCode on this Mac from Telegram."
    if (!s.configured) return "In Telegram, message @BotFather, send /newbot, then paste the token it gives you here."
    if (!s.paired) return `Now send /pair ${s.pair_code ?? ""} to @${s.bot_username} in Telegram.`
    return `Connected to @${s.bot_username}. Only your Telegram account can use it.`
  }
  return (
    <SettingsRow title="Telegram" description={description()}>
      <div data-action="localcode-telegram" class="flex items-center gap-2">
        <Show
          when={status()?.configured}
          fallback={
            <>
              <input
                type="password"
                autocomplete="off"
                placeholder="Bot token"
                class="w-40 rounded-md border border-v2-border-border-base bg-transparent px-2 py-1 text-[14px]"
                value={token()}
                onInput={(e) => setToken(e.currentTarget.value)}
              />
              <Button size="small" disabled={busy() || !token().trim()} onClick={() => void save()}>
                Save
              </Button>
            </>
          }
        >
          <Button size="small" variant="ghost" disabled={busy()} onClick={() => void run(() => call("off", {}))}>
            Turn off
          </Button>
        </Show>
      </div>
    </SettingsRow>
  )
}
