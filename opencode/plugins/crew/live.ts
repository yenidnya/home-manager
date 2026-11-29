/** Live crew state shared by every plugin instance in the process: who works, what waits for the human. */
import type { Member } from "./crew.ts"

export type Need = { id: string; sessionID: string; owner: string; member: Member; what: string; failure: boolean }
type Live = {
  busy: Set<string>
  crew: Set<string>
  needs: Map<string, Need>
  claimed: Set<string>
  listeners: Set<() => void>
}

const shared = globalThis as typeof globalThis & { crewLive?: Live }
export const live: Live = (shared.crewLive ??= {
  busy: new Set(),
  crew: new Set(),
  needs: new Map(),
  claimed: new Set(),
  listeners: new Set(),
})

let pending: ReturnType<typeof setTimeout> | undefined

// Bursts of events, such as a turn's start and its permission ask, reach clients as one change. Clients hear an RPC
// event from every location, so one plugin instance announces it for all.
export function changed() {
  pending ??= setTimeout(() => {
    pending = undefined
    const [first] = live.listeners
    first?.()
  }, 300)
}

export function onChange(listener: () => void) {
  live.listeners.add(listener)
  return () => {
    live.listeners.delete(listener)
  }
}
