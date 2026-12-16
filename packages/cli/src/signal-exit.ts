// A command whose normal way to end is a signal (`host` under launchd) marks it here, so SIGTERM or SIGINT after a
// clean teardown exits 0 instead of 143 or 130.
let clean = false

export function markClean() {
  clean = true
}

export function isClean() {
  return clean
}

export * as SignalExit from "./signal-exit"
