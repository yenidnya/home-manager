/** A feature's durable state, in worklog/<feature>/state.json. */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import path from "node:path"
import type { Kind } from "./workspace.ts"

export type TaskStatus = "active" | "passed" | "cancelled"
export type Task = {
  title: string
  status: TaskStatus
  stage: number
  fails: number
  root: string
  workdir: string
  builder: string
}
export type FeatureState = {
  kind: Kind
  root: string
  directory: string
  bases: Record<string, string>
  members: Record<string, string>
  tasks: Record<string, Task>
}

export function featureDir(worklogs: string, feature: string) {
  const dir = path.join(worklogs, feature)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function readState(dir: string): FeatureState | undefined {
  const file = path.join(dir, "state.json")
  return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as FeatureState) : undefined
}

export function writeState(dir: string, state: FeatureState) {
  const file = path.join(dir, "state.json")
  writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`)
  renameSync(`${file}.tmp`, file)
}

// One queue per feature, shared by every plugin instance in this process.
const shared = globalThis as typeof globalThis & { crewLocks?: Map<string, Promise<unknown>> }
const locks = (shared.crewLocks ??= new Map())

export function locked<T>(feature: string, work: () => Promise<T>) {
  const run = (locks.get(feature) ?? Promise.resolve()).then(work)
  locks.set(
    feature,
    run.catch(() => undefined),
  )
  return run
}
