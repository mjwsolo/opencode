import { type ComponentProps } from "solid-js"

// LocalCode: the localcode lockup (the filled blue house mark and the lowercase wordmark,
// docs/src/assets/brand/lockup-horizontal.svg) in place of OpenCode's block-letter wordmark.
// The props keep their meaning: muted dims it, outline draws the house as a line, fade is accepted.
export function Wordmark(
  props: Pick<ComponentProps<"svg">, "class"> & { fade?: boolean; muted?: boolean; outline?: boolean },
) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 234 42"
      fill="none"
      role="img"
      aria-label="localcode"
      classList={{
        [props.class ?? ""]: !!props.class,
        "overflow-visible [&_path]:[vector-effect:non-scaling-stroke]": props.outline,
      }}
      opacity={props.muted ? 0.6 : 1}
    >
      <g transform="scale(1.3)" stroke-width="2.5" stroke-linecap="square" stroke-linejoin="miter">
        <path
          pathLength={props.outline ? 1 : undefined}
          d="M4 27V13L16 5L28 13V27Z"
          fill={props.outline ? "none" : "#5B86FF"}
          stroke={props.outline ? "currentColor" : "#5B86FF"}
        />
        {props.outline ? null : (
          <path d="M2.75 12.33L16 3.5L29.25 12.33V15.34L16 6.5L2.75 15.34Z" fill="#96B2FF" stroke="none" />
        )}
        <path pathLength={props.outline ? 1 : undefined} d="M11 17.5L13.5 20L11 22.5" fill="none" stroke={props.outline ? "currentColor" : "#0B0E11"} />
        <rect x="17" y="17.5" width="5" height="5" fill={props.outline ? "currentColor" : "#0B0E11"} stroke="none" />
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
