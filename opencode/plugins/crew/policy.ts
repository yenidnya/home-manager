/** The crew policy in policy.yaml: crew members change anything on this machine and only read external systems. */
import { readFileSync } from "node:fs"
import path from "node:path"
import { type Crew, roleOf } from "./crew.ts"
import { record } from "./util.ts"

type Policy = { localMcp: string[]; mcpAllow: string[]; shellDeny: string[]; shellAllow: string[] }
type Verdict = { effect: "allow" | "deny"; message?: string }
type Evaluation = {
  readonly sessionID: string
  readonly agent?: string
  readonly action: string
  readonly resources: readonly string[]
  effect: "allow" | "ask" | "deny"
  message?: string
}

// memo.py holds the human's own memory, and opencode api reaches sessions that this policy does not govern.
const guarded = ["*memo.py*", "*opencode api*"]

const readVerbs = new Set(
  "get list read search query describe find lookup fetch retrieve download export view show check validate compare detect analyze analyzer inspect discover preview count diff explain outline".split(" "),
)

const writeVerbs = new Set(
  [
    "create add update delete remove set post edit editor write send upload publish submit run put cancel approve assign",
    "renew request report review rollback mitigate apply archive pin unpin invite leave mute unmute rename share start stop",
    "schedule save complete reopen sync move merge format sort duplicate copy subscribe unsubscribe revoke restore confirm",
    "open close manage comment index ingest scan ask reply react mark resolve grant import enable disable invoke trigger",
    "execute deploy push modify change patch replace clear reset register link unlink claim release lock unlock transfer",
    "checkout delegate reorder resize upsert insert append attach detach tag untag label vote join accept reject dismiss",
  ]
    .join(" ")
    .split(" "),
)

function strings(value: unknown) {
  return Array.isArray(value) ? value.map(String) : []
}

export function loadPolicy(root: string): Policy {
  const data: unknown = Bun.YAML.parse(readFileSync(path.join(root, "policy.yaml"), "utf8"))
  const policy = record(data) ? data : {}
  return {
    localMcp: strings(policy.local_mcp),
    mcpAllow: strings(policy.mcp_allow),
    shellDeny: strings(policy.shell_deny),
    shellAllow: strings(policy.shell_allow),
  }
}

function regex(pattern: string) {
  const escape = (char: string) => char.replace(/[.+^${}()|[\]\\]/g, "\\$&")
  const source = [...pattern].map((char) => (char === "*" ? "[\\s\\S]*" : char === "?" ? "[\\s\\S]" : escape(char)))
  return new RegExp(`^${source.join("")}$`)
}

// The wildcards of OpenCode permission rules, where a pattern ending in " *" also matches the bare command.
export function matches(pattern: string, value: string) {
  return regex(pattern).test(value) || (pattern.endsWith(" *") && regex(pattern.slice(0, -2)).test(value))
}

function words(name: string) {
  return name
    .split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
}

export function reads(tool: string) {
  const verb = words(tool).find((word) => readVerbs.has(word) || writeVerbs.has(word))
  return verb !== undefined && readVerbs.has(verb)
}

function blockedCommand(policy: Policy, command: string) {
  if (guarded.some((pattern) => matches(pattern, command))) return true
  const denied = policy.shellDeny.some((pattern) => matches(pattern, command))
  return denied && !policy.shellAllow.some((pattern) => matches(pattern, command))
}

function shellVerdict(crew: Crew, policy: Policy, resources: readonly string[]): Verdict {
  const command = resources.find((resource) => blockedCommand(policy, resource))
  if (!command) return { effect: "allow" }
  return { effect: "deny", message: `The crew policy blocks \`${command}\`. If it must run, ask the ${crew.flow.contact} to ask the human.` }
}

async function mcpVerdict(crew: Crew, policy: Policy, action: string): Promise<Verdict | undefined> {
  const { data: servers } = await crew.ctx.mcp.list()
  const server = servers.find((candidate) => action.startsWith(`${candidate.name}_`))?.name
  if (!server || policy.localMcp.includes(server)) return undefined
  const tool = action.slice(server.length + 1)
  if (reads(tool) || policy.mcpAllow.some((pattern) => matches(pattern, action))) return undefined
  return {
    effect: "deny",
    message: `Crew members only read ${server}, and ${tool} changes it. If it must run, ask the ${crew.flow.contact} to ask the human.`,
  }
}

// Subagents a crew member starts run with their own agents, so the policy follows the session's ancestry.
async function governed(crew: Crew, sessionID: string, agent?: string): Promise<boolean> {
  if (roleOf(crew, agent)) return true
  const session = await crew.ctx.session.get({ sessionID }).catch(() => undefined)
  if (!session) return false
  if (roleOf(crew, session.agent) || record(session.metadata?.crew)) return true
  return session.parentID ? governed(crew, session.parentID) : false
}

function verdictFor(crew: Crew, policy: Policy, event: Evaluation) {
  if (event.action === "shell") return Promise.resolve(shellVerdict(crew, policy, event.resources))
  return event.action.includes("_") ? mcpVerdict(crew, policy, event.action) : Promise.resolve(undefined)
}

// Crew sessions run unwatched: a shell command the policy allows runs without asking, and a blocked one fails at once.
export function enforce(crew: Crew, policy: Policy) {
  return crew.ctx.permission.hook("evaluate", async (event: Evaluation) => {
    const verdict = await verdictFor(crew, policy, event)
    if (!verdict || (verdict.effect === "allow" && event.effect !== "ask")) return
    if (!(await governed(crew, event.sessionID, event.agent))) return
    event.effect = verdict.effect
    if (verdict.message) event.message = verdict.message
  })
}
