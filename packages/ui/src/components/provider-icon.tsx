import type { Component, JSX } from "solid-js"
import { createMemo, splitProps } from "solid-js"
import sprite from "./provider-icons/sprite.svg"
import { iconNames } from "./provider-icons/types"
import { Mark } from "./logo"

export type ProviderIconProps = JSX.SVGElementTags["svg"] & {
  id: string
}

/** Whether a provider has its own icon. Others fall back to a generic one, which callers may prefer to leave out. */
export function hasProviderIcon(id: string) {
  return iconNames.some((name) => name === id)
}

export const ProviderIcon: Component<ProviderIconProps> = (props) => {
  const [local, rest] = splitProps(props, ["id", "class", "classList"])
  const resolved = createMemo(() => (hasProviderIcon(local.id) ? local.id : "synthetic"))

  // LocalCode: the local provider wears the house mark, not the generic provider glyph.
  if (local.id === "localcode")
    return (
      <span
        data-component="provider-icon"
        class={local.class}
        style={{ display: "inline-flex", width: `${rest.width ?? 16}px`, height: `${rest.height ?? 16}px` }}
      >
        <Mark class="size-full" />
      </span>
    )

  return (
    <svg
      data-component="provider-icon"
      {...rest}
      classList={{
        ...local.classList,
        [local.class ?? ""]: !!local.class,
      }}
    >
      <use href={`${sprite}#${resolved()}`} />
    </svg>
  )
}
