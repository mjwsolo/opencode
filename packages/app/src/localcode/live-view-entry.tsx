// The Live view header button, loaded only when the page first draws it: LocalCode's phone screens stay out of the
// main bundle, and loading them never suspends the header.
import { createSignal, onMount, Show, type Component } from "solid-js"
import { Dynamic } from "solid-js/web"

export function LiveViewEntry() {
  const [button, setButton] = createSignal<Component>()
  onMount(() => {
    void import("./live-view").then(
      (module) => setButton(() => module.LiveViewButton),
      () => undefined,
    )
  })
  return <Show when={button()}>{(component) => <Dynamic component={component()} />}</Show>
}
