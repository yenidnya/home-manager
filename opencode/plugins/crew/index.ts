/** Crew: long-lived specialist agents, each with its role's own memory, that move tasks through a pipeline. */
import { execFile } from "node:child_process"
import { realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { Agent, Plugin } from "@opencode/plugin"
import { type Crew, caller, enlist, requireRole, roleOf, send } from "./crew.ts"
import { loadFlow } from "./flow.ts"
import { loadRoles, type Rule, system } from "./roles.ts"
import { board, control, verdict } from "./tasks.ts"
import { commands, watchHuman } from "./learn.ts"
import { onChange } from "./live.ts"
import { enforce, loadPolicy } from "./policy.ts"
import { CrewRpc } from "./rpc.ts"
import { overview } from "./view.ts"
import { watch } from "./watch.ts"

type Call = { sessionID: string; agent: string; signal: AbortSignal }
type Input = Record<string, unknown>

const root = realpathSync(path.dirname(fileURLToPath(import.meta.url)))
const worklogs = path.join(root, "worklog")
const memo = realpathSync(path.join(root, "..", "optmem", "memo.py"))
const home = os.homedir()
const memoShown = memo.startsWith(home + path.sep) ? `~${memo.slice(home.length)}` : memo
const toolNames = ["crew_start", "crew_send", "crew_memo", "crew_board", "crew_task", "crew_verdict"]

// The human's own memory, the crew's definitions and the feature state stay out of every crew member's reach.
const guards: Rule[] = [
  { action: "edit", resource: `${root}/**`, effect: "deny" },
  { action: "edit", resource: `${worklogs}/**`, effect: "allow" },
  { action: "edit", resource: `${worklogs}/*/state.json`, effect: "deny" },
  { action: "external_directory", resource: `${worklogs}/**`, effect: "allow" },
]

function runMemo(args: string[], role: string, signal: AbortSignal) {
  const env = { ...process.env, MEMORY_DIR: path.join(root, role, "memo") }
  return new Promise<string>((resolve) => {
    execFile(memo, args, { env, signal, timeout: 60_000, maxBuffer: 1024 * 1024, encoding: "utf8" }, (error, stdout, stderr) => {
      const output = [stdout, stderr].filter((part) => part.trim()).join("\n")
      resolve(output || error?.message || "")
    })
  })
}

async function remember(crew: Crew, input: Input, call: Call) {
  const role = requireRole(crew, call.agent)
  const args = Array.isArray(input.args) ? input.args.filter((arg): arg is string => typeof arg === "string") : []
  if (!args.length) throw new Error('args is empty. Start with ["wake"].')
  const output = await runMemo(args, role, call.signal)
  return output.replaceAll(memo, "crew_memo").replaceAll(memoShown, "crew_memo")
}

function toolsFor(crew: Crew, role: string | undefined) {
  if (!role) return new Set<string>()
  const names = ["crew_send", "crew_memo", "crew_board"]
  if (role !== crew.flow.stages[0]) names.push("crew_start")
  if (role === crew.flow.owner) names.push("crew_task")
  if (crew.flow.stages.includes(role)) names.push("crew_verdict")
  return new Set(names)
}

function schema(properties: Record<string, unknown>, required: string[]) {
  return { type: "object", properties, required, additionalProperties: false }
}

function tools(crew: Crew) {
  const options = { codemode: false }
  const content = (work: Promise<string>) => work.then((value) => ({ content: value }))
  const asMember = (call: Call, work: (member: Awaited<ReturnType<typeof caller>>) => Promise<string>) =>
    content(caller(crew, call).then(work))
  return [
    {
      name: "crew_start",
      description:
        "Join a feature as your role. The first call names the feature workspace: a git checkout or a Brazil workspace that serves this feature only. It puts every repository there on the feature branch and returns the worklog path.",
      input: schema(
        {
          feature: { type: "string", description: "Kebab-case feature name, e.g. otp-sign-in" },
          directory: { type: "string", description: "The feature workspace. Default: this session's directory" },
        },
        ["feature"],
      ),
      options,
      execute: (input: Input, call: Call) => content(enlist(crew, call, input)),
    },
    {
      name: "crew_send",
      description:
        "Message a teammate on your feature. It queues in their session and wakes them when idle; the first message to a role starts its session. Task results go through crew_verdict instead.",
      input: schema(
        {
          to: { type: "string", enum: [...crew.roles.keys()] },
          task: { type: "string", description: `Task ID. Required when messaging the ${crew.flow.stages[0]}, who works per task` },
          text: { type: "string", description: "Line 1 is a headline word and the next action; at most 10 lines" },
        },
        ["to", "text"],
      ),
      options,
      execute: (input: Input, call: Call) => asMember(call, (member) => send(crew, member, call.sessionID, input)),
    },
    {
      name: "crew_memo",
      description:
        'Your role\'s memory (OptMem). args are memo arguments: ["wake"], ["note", "<one line>"], ["recall", "<regex>"], ["zoom", "<a-b>"], ["nap", "<a-b>", "<line>"].',
      input: schema({ args: { type: "array", items: { type: "string" }, minItems: 1 } }, ["args"]),
      options,
      execute: (input: Input, call: Call) => content(remember(crew, input, call)),
    },
    {
      name: "crew_board",
      description: "The feature's tasks: who holds each one, its status, how often it failed, and its workspace.",
      input: schema({}, []),
      options,
      execute: (_input: Input, call: Call) => asMember(call, (member) => board(crew, member.feature)),
    },
    {
      name: "crew_task",
      description: `Start or cancel a task. start creates the task's workspace, its branch in every repository and its ${crew.flow.stages[0]} session, and hands it the brief. cancel removes its workspace and keeps its branch.`,
      input: schema(
        {
          action: { type: "string", enum: ["start", "cancel"] },
          task: { type: "string", description: "Short ID, e.g. T1" },
          title: { type: "string", description: "start: one line" },
          brief: { type: "string", description: "start: goal, files, done-when, test command; at most 10 lines" },
        },
        ["action", "task"],
      ),
      options,
      execute: (input: Input, call: Call) => asMember(call, (member) => control(crew, member, input)),
    },
    {
      name: "crew_verdict",
      description:
        "Report your stage's result for a task. pass moves it to the next stage, or onto the feature branch after the last one; fail sends it back to be fixed.",
      input: schema(
        {
          task: { type: "string" },
          verdict: { type: "string", enum: ["pass", "fail"] },
          text: { type: "string", description: "What you did or checked, and what you found; at most 10 lines" },
        },
        ["task", "verdict", "text"],
      ),
      options,
      execute: (input: Input, call: Call) => asMember(call, (member) => verdict(crew, member, call.sessionID, input)),
    },
  ]
}

function registerAgents(crew: Crew) {
  return crew.ctx.agent.transform((editor) => {
    const defaults = editor.get("build")?.permissions ?? []
    for (const role of crew.roles.values()) {
      editor.update(`crew/${role.id}`, (info) => {
        info.name = Agent.Name.make(role.name)
        info.description = role.description
        info.mode = "primary"
        info.system = system(crew.root, role, crew.roles, crew.flow)
        info.permissions = [...defaults, ...role.permissions, ...guards]
        if (role.color) info.color = role.color
        if (role.model) info.model = role.model
      })
    }
  })
}

type Registration = Awaited<ReturnType<Plugin.Context["agent"]["transform"]>>

// Config agents and global rules register after package plugins, so the crew registers its agents again after each
// plugin update of its location to keep their rules last. The first registration covers a hot reload, which sends none.
function registerLast(ctx: Plugin.Context, register: () => Promise<Registration>) {
  const controller = new AbortController()
  const { signal } = controller
  let current = register()
  void (async () => {
    for await (const event of ctx.event.subscribe({ types: ["plugin.updated"], signal })) {
      if (event.location && event.location.directory !== ctx.location.directory) continue
      const previous = current
      current = register()
      await (await previous).dispose()
    }
  })().catch((error) => signal.aborted || console.error(error))
  return () => controller.abort()
}

export default Plugin.define({
  id: "crew",
  async setup(ctx) {
    const roles = loadRoles(root)
    const crew: Crew = { ctx, root, worklogs, roles, flow: loadFlow(root, new Set(roles.keys())) }
    await ctx.tool.transform((editor) => {
      for (const tool of tools(crew)) editor.add(tool)
    })
    await ctx.command.transform((editor) => {
      for (const command of commands(crew)) editor.add(command)
    })
    await watchHuman(crew)
    await ctx.session.hook("context", (event) => {
      const allowed = toolsFor(crew, roleOf(crew, event.agent))
      for (const name of toolNames) if (!allowed.has(name)) delete event.tools[name]
    })
    const stopWatching = watch(crew)
    await enforce(crew, loadPolicy(root))
    const rpc = await ctx.rpc.register(CrewRpc, { overview: () => overview(crew) })
    const stopAnnouncing = onChange(() => void rpc.events.emit("changed", {}))
    const stopRegistering = registerLast(ctx, () => registerAgents(crew))
    return () => {
      stopWatching()
      stopAnnouncing()
      stopRegistering()
    }
  },
})
