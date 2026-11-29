/** Crew members: their sessions, the messages between them, and the feature they join. */
import { appendFileSync, existsSync, realpathSync } from "node:fs"
import path from "node:path"
import type { Plugin } from "@opencode/plugin"
import type { Flow } from "./flow.ts"
import { changed, live } from "./live.ts"
import type { Roles, Rule } from "./roles.ts"
import { type FeatureState, featureDir, locked, readState, writeState } from "./state.ts"
import { record, stamp, text } from "./util.ts"
import { featureBranch, locate, prepare } from "./workspace.ts"

export type Crew = { ctx: Plugin.Context; root: string; worklogs: string; roles: Roles; flow: Flow }
export type Member = { feature: string; role: string; task?: string }
export type Message = { from: Member; to: Member; task?: string; body: string }

const featurePattern = /^[a-z0-9][a-z0-9-]{1,47}$/

export function roleOf(crew: Crew, agent: string | undefined) {
  const id = agent?.startsWith("crew/") ? agent.slice("crew/".length) : undefined
  return id && crew.roles.has(id) ? id : undefined
}

export function requireRole(crew: Crew, agent: string) {
  const role = roleOf(crew, agent)
  if (!role) throw new Error("Only crew agents (crew/<role>) can use crew tools.")
  return role
}

export function title(member: Member) {
  return [member.feature, member.role, member.task].filter(Boolean).join(" · ")
}

export async function memberOf(crew: Crew, sessionID: string): Promise<Member | undefined> {
  const session = await crew.ctx.session.get({ sessionID })
  const value = session.metadata?.crew
  if (!record(value) || typeof value.feature !== "string" || typeof value.role !== "string") return undefined
  const member = { feature: value.feature, role: value.role }
  return typeof value.task === "string" ? { ...member, task: value.task } : member
}

// The member a tool call speaks for. A session whose agent was switched away from its role cannot act for it.
export async function caller(crew: Crew, call: { sessionID: string; agent: string }) {
  const role = requireRole(crew, call.agent)
  const member = await memberOf(crew, call.sessionID)
  if (!member) throw new Error(`This session has no feature yet. The ${crew.flow.contact} calls crew_start first.`)
  if (member.role !== role) throw new Error(`This session belongs to the ${member.role}; switch it back to crew/${member.role}.`)
  return member
}

export function alive(crew: Crew, sessionID: string | undefined) {
  if (!sessionID) return Promise.resolve(false)
  return crew.ctx.session.get({ sessionID }).then(
    () => true,
    () => false,
  )
}

export function introduce(crew: Crew, sessionID: string, member: Member, lines: string[] = []) {
  const task = member.task ? `, task ${member.task}` : ""
  const value = [
    `You are the ${member.role} on feature "${member.feature}"${task}.`,
    `Worklog: ${featureDir(crew.worklogs, member.feature)}`,
    ...lines,
  ].join("\n")
  return crew.ctx.session.instructions.entry.put({ sessionID, key: "crew", value })
}

export async function createSession(crew: Crew, member: Member, directory: string, permissions?: Rule[]) {
  const session = await crew.ctx.session.create({
    title: title(member),
    agent: `crew/${member.role}`,
    location: { directory },
    metadata: { crew: member },
    ...(permissions ? { permissions } : {}),
  })
  live.crew.add(session.id)
  return session.id
}

function featureLines(state: FeatureState, feature: string) {
  return [`Feature workspace: ${state.directory}, on branch ${featureBranch(feature)} in every repository.`]
}

// A role that serves the whole feature gets its session on its first message.
export async function featureMember(crew: Crew, state: FeatureState, member: Member) {
  const existing = state.members[member.role]
  if (existing && (await alive(crew, existing))) return existing
  const sessionID = await createSession(crew, member, state.directory)
  await introduce(crew, sessionID, member, featureLines(state, member.feature))
  state.members[member.role] = sessionID
  return sessionID
}

export function logLine(crew: Crew, feature: string, line: { from: string; to: string; task?: string; body: string }) {
  const task = line.task ? ` ${line.task}` : ""
  const entry = `- ${stamp()} ${line.from} → ${line.to}${task}: ${line.body.split("\n")[0]}\n`
  appendFileSync(path.join(featureDir(crew.worklogs, feature), "log.md"), entry)
}

export async function deliver(crew: Crew, sessionID: string, message: Message) {
  const { from, to, task, body } = message
  const about = task ? ` task="${task}"` : ""
  await crew.ctx.session.synthetic({
    sessionID,
    text: `<crew-message from="${from.role}" to="${to.role}" feature="${to.feature}"${about}>\n${body}\n</crew-message>`,
    description: `${from.role} → ${to.role}${task ? ` (${task})` : ""}`,
    delivery: "queue",
  })
  logLine(crew, to.feature, { from: from.role, to: to.role, task, body })
}

// Runs one change to a feature's state under its lock, and saves what changed even when the change fails part way.
export function withFeature<T>(crew: Crew, feature: string, work: (state: FeatureState) => Promise<T>) {
  return locked(feature, async () => {
    const dir = featureDir(crew.worklogs, feature)
    const state = readState(dir)
    if (!state) throw new Error(`${feature} has not started. The ${crew.flow.contact} calls crew_start first.`)
    try {
      return await work(state)
    } finally {
      writeState(dir, state)
      changed()
    }
  })
}

async function newState(directory: string, feature: string): Promise<FeatureState> {
  const workspace = await locate(directory)
  const bases = await prepare(workspace, feature)
  return { kind: workspace.kind, root: workspace.root, directory, bases, members: {}, tasks: {} }
}

async function claimRole(crew: Crew, state: FeatureState, member: Member, sessionID: string) {
  const holder = state.members[member.role]
  if (holder && holder !== sessionID && (await alive(crew, holder)))
    throw new Error(`${member.feature} already has a ${member.role}: session ${holder}.`)
  state.members[member.role] = sessionID
}

export function enlist(crew: Crew, call: { sessionID: string; agent: string }, input: Record<string, unknown>) {
  const role = requireRole(crew, call.agent)
  const feature = text(input.feature)
  if (role === crew.flow.stages[0]) throw new Error(`The ${role} joins a feature through crew_task.`)
  if (!feature || !featurePattern.test(feature)) throw new Error("feature must be kebab-case: a-z, 0-9 and -.")
  const member = { feature, role }
  return locked(feature, async () => {
    const dir = featureDir(crew.worklogs, feature)
    const session = await crew.ctx.session.get({ sessionID: call.sessionID })
    const requested = text(input.directory) ?? session.location.directory
    if (!existsSync(requested)) throw new Error(`${requested} does not exist.`)
    const state = readState(dir) ?? (await newState(realpathSync(requested), feature))
    await claimRole(crew, state, member, call.sessionID)
    writeState(dir, state)
    live.crew.add(call.sessionID)
    changed()
    await crew.ctx.session.update({ sessionID: call.sessionID, title: title(member), metadata: { ...session.metadata, crew: member } })
    await introduce(crew, call.sessionID, member, featureLines(state, feature))
    return `You are the ${role} on ${feature}. Worklog: ${dir}. ${featureLines(state, feature)[0]}`
  })
}

export async function send(crew: Crew, from: Member, sessionID: string, input: Record<string, unknown>) {
  const to = text(input.to) ?? ""
  const body = text(input.text)
  const task = text(input.task)
  if (!crew.roles.has(to)) throw new Error(`to must be a crew role: ${[...crew.roles.keys()].join(", ")}.`)
  if (!body) throw new Error("text is empty.")
  return withFeature(crew, from.feature, async (state) => {
    const target = await recipient(crew, state, { feature: from.feature, role: to, task })
    if (target === sessionID) throw new Error("That is this session.")
    await deliver(crew, target, { from, to: { feature: from.feature, role: to }, task: task ?? from.task, body })
    return `Queued for the ${to}${task ? ` of ${task}` : ""} (session ${target}). It wakes when idle; replies arrive as crew-messages.`
  })
}

// The builder works per task; every other role serves the whole feature.
async function recipient(crew: Crew, state: FeatureState, member: Member) {
  if (member.role !== crew.flow.stages[0]) return featureMember(crew, state, member)
  const task = member.task ? state.tasks[member.task] : undefined
  if (!task) throw new Error(`The ${member.role} works per task: pass the task ID.`)
  if (task.status !== "active") throw new Error(`${member.task} is ${task.status}.`)
  return task.builder
}
