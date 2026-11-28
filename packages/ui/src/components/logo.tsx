import { type ComponentProps } from "solid-js"

// LocalCode: the house mark (docs/assets/brand/house-mark.svg) and the lowercase wordmark, in place of OpenCode's.
export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="2 2 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ color: "var(--icon-strong-base)" }}
    >
      <g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter">
        <path d="M4 27V13L16 5L28 13V27Z" />
        <path d="M11 17.5L13.5 20L11 22.5" />
      </g>
      <rect x="17" y="17.5" width="5" height="5" fill="#5F87FF" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="2 2 28 28"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      style={{ color: "var(--icon-strong-base)" }}
    >
      <g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter">
        <path d="M4 27V13L16 5L28 13V27Z" />
        <path d="M11 17.5L13.5 20L11 22.5" />
      </g>
      <rect x="17" y="17.5" width="5" height="5" fill="#5F87FF" />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
      style={{ color: "var(--icon-strong-base)" }}
    >
      <g transform="translate(0 0) scale(1.3)">
      <g fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter">
        <path d="M4 27V13L16 5L28 13V27Z" />
        <path d="M11 17.5L13.5 20L11 22.5" />
      </g>
      <rect x="17" y="17.5" width="5" height="5" fill="#5F87FF" />
      </g>
      <text
        x="48"
        y="31"
        fill="currentColor"
        font-family="ui-monospace, SFMono-Regular, Menlo, monospace"
        font-size="30"
        font-weight="600"
        textLength="184"
        lengthAdjust="spacingAndGlyphs"
      >
        localcode
      </text>
    </svg>
  )
}
