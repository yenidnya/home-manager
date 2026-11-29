/** The overview the crew RPC serves: every feature in the worklog, its members, tasks and what waits for the human. */
import { existsSync, readdirSync, statSync } from "node:fs"
import path from "node:path"
import type { Crew } from "./crew.ts"
import type { FeatureView, MemberView, NeedView, Overview } from "./rpc.ts"
import { type FeatureState, readState } from "./state.ts"
import { live } from "./live.ts"

type Seat = { role: string; task?: string; sessionID: string }

function seats(crew: Crew, state: FeatureState): Seat[] {
  const builder = crew.flow.stages[0]
  const members = Object.entries(state.members).map(([role, sessionID]) => ({ role, sessionID }))
  const tasks = Object.entries(state.tasks)
    .filter(([, task]) => task.status === "active")
    .map(([id, task]) => ({ role: builder, task: id, sessionID: task.builder }))
  return [...members, ...tasks]
}

async function memberViews(crew: Crew, state: FeatureState, needs: NeedView[]): Promise<MemberView[]> {
  const views = await Promise.all(
    seats(crew, state).map(async (seat) => {
      const session = await crew.ctx.session.get({ sessionID: seat.sessionID }).catch(() => undefined)
      if (!session) return undefined
      live.crew.add(seat.sessionID)
      const waiting = needs.filter((need) => live.needs.get(need.id)?.owner === seat.sessionID).length
      return { ...seat, title: session.title ?? seat.role, busy: live.busy.has(seat.sessionID), needs: waiting }
    }),
  )
  return views.filter((view): view is MemberView => view !== undefined)
}

function needViews(feature: string): NeedView[] {
  return [...live.needs.values()]
    .filter((need) => need.member.feature === feature)
    .map(({ id, sessionID, member, what }) => ({ id, sessionID, role: member.role, ...task(member.task), what }))
}

// RPC output is JSON, which has no undefined, so an absent task is an absent key.
function task(id: string | undefined) {
  return id ? { task: id } : {}
}

async function featureView(crew: Crew, name: string): Promise<FeatureView | undefined> {
  const dir = path.join(crew.worklogs, name)
  const state = readState(dir)
  if (!state) return undefined
  const needs = needViews(name)
  const members = await memberViews(crew, state, needs)
  if (!members.length) return undefined
  const tasks = Object.entries(state.tasks).map(([id, task]) => ({
    id,
    title: task.title,
    status: task.status,
    ...(task.status === "active" ? { holder: crew.flow.stages[task.stage] } : {}),
    fails: task.fails,
  }))
  const updated = statSync(path.join(dir, "state.json")).mtimeMs
  return { name, directory: state.directory, updated, members, tasks, needs }
}

export async function overview(crew: Crew): Promise<Overview> {
  const names = existsSync(crew.worklogs) ? readdirSync(crew.worklogs) : []
  const features = await Promise.all(names.map((name) => featureView(crew, name)))
  const present = features.filter((feature): feature is FeatureView => feature !== undefined)
  return { features: present.sort((a, b) => b.updated - a.updated) }
}
