// A data load for the LocalCode phone screens that never throws into the page. Solid's createResource rethrows a
// failed load when it is read, which takes the whole app to its error screen; a dropped Wi-Fi packet or a Mac that
// is restarting must only show a message in the screen that asked.
import { createResource, createSignal, type Resource, type ResourceActions } from "solid-js"

export type Loaded<T> = (() => T | undefined) & { readonly loading: boolean; readonly error: string | undefined }

export function load<T>(fetcher: () => Promise<T>): [Loaded<T>, ResourceActions<T | undefined>]
export function load<S, T>(source: () => S | false | null | undefined, fetcher: (source: S) => Promise<T>): [Loaded<T>, ResourceActions<T | undefined>]
export function load(...args: any[]): any {
  const [error, setError] = createSignal<string>()
  const guard = (run: () => Promise<unknown>) =>
    run().then(
      (value) => {
        setError(undefined)
        return value
      },
      (cause) => {
        setError(cause instanceof Error ? cause.message : String(cause))
        return undefined
      },
    )
  const [value, actions] =
    args.length === 1
      ? createResource(() => guard(args[0]))
      : createResource(args[0], (source: unknown) => guard(() => args[1](source)))
  const read = (() => (value as Resource<unknown>)()) as any
  Object.defineProperty(read, "loading", { get: () => value.loading })
  Object.defineProperty(read, "error", { get: () => error() })
  return [read, actions]
}
