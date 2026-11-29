/** Task moves (start, verdicts, cancel) and the task board. Each move runs under the feature's lock. */
import { writeFileSync } from "node:fs"
import path from "node:path"
import { type Crew, type Member, createSession, deliver, featureMember, introduce, withFeature } from "./crew.ts"
import type { Rule } from "./roles.ts"
import { type FeatureState, type Task, featureDir, readState } from "./state.ts"
import { text } from "./util.ts"
import {
  type Workspace,
  change,
  commitsAhead,
  createTask,
  current,
  fastForward,
  featureBranch,
  mergeFeature,
  offBranch,
  prepare,
  removeTask,
  taskBranch,
  uncommitted,
} from "./workspace.ts"

type Move = { crew: Crew; state: FeatureState; id: string; task: Task; caller: Member; body: string }

const taskPattern = /^[A-Za-z][A-Za-z0-9-]{0,15}$/

const featureOf = (state: FeatureState): Workspace => ({ kind: state.kind, root: state.root })
const taskOf = (state: FeatureState, task: Task): Workspace => ({ kind: state.kind, root: task.root })

function builderOf(crew: Crew, feature: string, id: string): Member {
  return { feature, role: crew.flow.stages[0], task: id }
}

function ownerOf(crew: Crew, feature: string): Member {
  return { feature, role: crew.flow.owner }
}

function findTask(state: FeatureState, id: string | undefined) {
  const task = id ? state.tasks[id] : undefined
  if (!id || !task) throw new Error(`No task ${id ?? ""}. crew_board lists the tasks.`)
  if (task.status !== "active") throw new Error(`${id} is ${task.status}.`)
  return { id, task }
}

// The feature branch is the plugin's to move, so the builder keeps out of the feature workspace. Session rules come
// after the agent's, so the agent's state guard still holds.
function builderRules(state: FeatureState): Rule[] {
  return [
    { action: "edit", resource: `${state.root}/**`, effect: "deny" },
    { action: "external_directory", resource: `${state.root}/*`, effect: "deny" },
  ]
}

async function writeChange(crew: Crew, move: Move) {
  const patch = await change(taskOf(move.state, move.task), move.caller.feature, move.id)
  const file = path.join(featureDir(crew.worklogs, move.caller.feature), `${move.id}.patch`)
  writeFileSync(file, patch)
  return file
}

function start(crew: Crew, caller: Member, input: Record<string, unknown>) {
  const id = text(input.task)
  const title = text(input.title)
  const brief = text(input.brief)
  if (!id || !taskPattern.test(id) || id.toLowerCase() === "main") throw new Error("task must be a short ID such as T1.")
  if (!title || !brief) throw new Error("start needs a title and a brief.")
  return withFeature(crew, caller.feature, async (state) => {
    if (state.tasks[id]) throw new Error(`${id} exists already. Start a new ID.`)
    const member = builderOf(crew, caller.feature, id)
    await prepare(featureOf(state), caller.feature).then((bases) => Object.assign(state.bases, bases))
    const workspace = await createTask(featureOf(state), caller.feature, id)
    const workdir = path.join(workspace.root, path.relative(state.root, state.directory))
    const builder = await createSession(crew, member, workdir, builderRules(state))
    await introduce(crew, builder, member, [
      `Task workspace: ${workspace.root}. Edit files only there.`,
      `Commit your work on ${taskBranch(caller.feature, id)}, which every repository there has checked out.`,
    ])
    state.tasks[id] = { title, status: "active", stage: 0, fails: 0, root: workspace.root, workdir, builder }
    await deliver(crew, builder, { from: caller, to: member, task: id, body: `Handoff: ${id} ${title}\n${brief}` })
    return `Started ${id} in ${workspace.root}. Its ${member.role} session is ${builder}.`
  })
}

function cancel(crew: Crew, caller: Member, input: Record<string, unknown>) {
  return withFeature(crew, caller.feature, async (state) => {
    const { id, task } = findTask(state, text(input.task))
    task.status = "cancelled"
    await removeTask(featureOf(state), taskOf(state, task), caller.feature, id, false)
    await crew.ctx.session.update({ sessionID: task.builder, archived: true })
    return `${id} is cancelled. Its workspace is removed; its branch ${taskBranch(caller.feature, id)} keeps its commits.`
  })
}

export function control(crew: Crew, caller: Member, input: Record<string, unknown>) {
  if (caller.role !== crew.flow.owner) throw new Error(`Only the ${crew.flow.owner} controls tasks.`)
  if (input.action === "start") return start(crew, caller, input)
  if (input.action === "cancel") return cancel(crew, caller, input)
  throw new Error("action is start or cancel.")
}

async function joined(move: Move) {
  const { crew, state, id, task, caller } = move
  task.status = "passed"
  await removeTask(featureOf(state), taskOf(state, task), caller.feature, id, true)
  await crew.ctx.session.update({ sessionID: task.builder, archived: true })
  const owner = ownerOf(crew, caller.feature)
  const sessionID = await featureMember(crew, state, owner)
  const body = `Verdict: passed ${id} ${task.title}. Its commits joined ${featureBranch(caller.feature)} in ${state.directory}.\n${move.body}`
  await deliver(crew, sessionID, { from: caller, to: owner, task: id, body })
  return `${id} passed every stage, and its commits joined ${featureBranch(caller.feature)}.`
}

function mergeNote(merge: { conflicts: string[]; errors: string[] }) {
  if (merge.errors.length) return `The merge stopped: ${merge.errors.join("; ")}. Merge the feature branch by hand.`
  if (merge.conflicts.length) return `Resolve the conflicts in: ${merge.conflicts.join(", ")}, then commit the merge.`
  return "It merged cleanly."
}

// The feature branch moved while the task was in its stages, so it merges into the task and the task starts again.
async function merged(move: Move) {
  const { crew, state, id, task, caller } = move
  const merge = await mergeFeature(taskOf(state, task), caller.feature, id)
  task.stage = 0
  const body = `Verdict: merged ${id}. ${featureBranch(caller.feature)} moved while it was in its stages, so it is merged into ${taskBranch(caller.feature, id)}. ${mergeNote(merge)}\nRerun the tests, then call crew_verdict pass.`
  await deliver(crew, task.builder, { from: caller, to: builderOf(crew, caller.feature, id), task: id, body })
  return `${id} passed, but ${featureBranch(caller.feature)} moved meanwhile. It went back to the ${crew.flow.stages[0]} with the merge.`
}

async function requireCommitted(move: Move) {
  const workspace = taskOf(move.state, move.task)
  const branch = taskBranch(move.caller.feature, move.id)
  const off = await offBranch(workspace, move.caller.feature, move.id)
  if (off.length) throw new Error(`Switch back to ${branch} in: ${off.join(", ")}. The task's commits belong there.`)
  const loose = await uncommitted(workspace)
  if (loose.length) throw new Error(`Commit your work first, or remove what does not belong. Uncommitted:\n${loose.join("\n")}`)
  if (!(await commitsAhead(workspace, move.caller.feature, move.id))) throw new Error(`${move.id} has no commits on ${branch} yet.`)
}

// A failed join can leave some repositories joined; joining again is safe, since each step is a fast-forward.
async function join(move: Move) {
  const { crew, state, id, task, caller } = move
  if (!(await current(taskOf(state, task), caller.feature, id))) return merged(move)
  try {
    await fastForward(featureOf(state), taskOf(state, task), caller.feature, id)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`${id} passed, but its commits could not join ${featureBranch(caller.feature)}: ${reason}\nTell the ${crew.flow.owner} with crew_send, and pass ${id} again when the ${crew.flow.owner} says to.`)
  }
  return joined(move)
}

async function pass(move: Move) {
  const { crew, state, id, task, caller } = move
  if (task.stage === 0) await requireCommitted(move)
  const next = task.stage + 1
  if (next === crew.flow.stages.length) return join(move)
  const patch = await writeChange(crew, move)
  const to = { feature: caller.feature, role: crew.flow.stages[next] }
  const sessionID = await featureMember(crew, state, to)
  task.stage = next
  const body = [`Handoff: ${id} ${task.title}`, move.body, `Change: ${patch}`, `Task workspace: ${task.workdir}`].join("\n")
  await deliver(crew, sessionID, { from: caller, to, task: id, body })
  return `${id} moved to the ${to.role}.`
}

async function fail(move: Move) {
  const { crew, id, task, caller } = move
  task.fails += 1
  task.stage = 0
  const body = `Verdict: fail ${id}, fail ${task.fails}, from the ${caller.role}.\n${move.body}`
  await deliver(crew, task.builder, { from: caller, to: builderOf(crew, caller.feature, id), task: id, body })
  return `${id} went back to the ${crew.flow.stages[0]} (fail ${task.fails}).`
}

function requireHolder(crew: Crew, caller: Member, sessionID: string, move: { id: string; task: Task; outcome: string }) {
  const { id, task, outcome } = move
  const holder = crew.flow.stages[task.stage]
  const builderTurn = task.stage === 0
  if (caller.role !== holder || (builderTurn && sessionID !== task.builder))
    throw new Error(`${id} is with the ${holder}${builderTurn ? ` in session ${task.builder}` : ""}, not with you.`)
  if (builderTurn && outcome === "fail")
    throw new Error(`The ${holder} passes its own work, or sends Blocked: to the ${crew.flow.owner} with crew_send.`)
}

export function verdict(crew: Crew, caller: Member, sessionID: string, input: Record<string, unknown>) {
  const body = text(input.text)
  if (input.verdict !== "pass" && input.verdict !== "fail") throw new Error("verdict is pass or fail.")
  if (!body) throw new Error("text is empty: say what you checked and found.")
  const outcome = input.verdict
  return withFeature(crew, caller.feature, async (state) => {
    const { id, task } = findTask(state, text(input.task))
    requireHolder(crew, caller, sessionID, { id, task, outcome })
    const move = { crew, state, id, task, caller, body }
    return outcome === "pass" ? pass(move) : fail(move)
  })
}

export async function board(crew: Crew, feature: string) {
  const state = readState(featureDir(crew.worklogs, feature))
  if (!state) throw new Error(`${feature} has not started.`)
  const rows = Object.entries(state.tasks).map(([id, task]) => {
    const holder = task.status === "active" ? crew.flow.stages[task.stage] : "-"
    return `| ${id} | ${task.title} | ${holder} | ${task.status} | ${task.fails} | ${task.root} |`
  })
  const table = rows.length
    ? ["| Task | Title | With | Status | Fails | Workspace |", "|---|---|---|---|---|---|", ...rows].join("\n")
    : "No tasks yet."
  const bases = Object.entries(state.bases).map(([repo, sha]) => `- ${repo}: ${featureBranch(feature)} started at ${sha}`)
  return [`Feature workspace: ${state.directory} (${state.kind}).`, ...bases, "", table].join("\n")
}
