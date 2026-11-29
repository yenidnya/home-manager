/** Crew roles: the <role>/agent.md definitions and the system prompt each role runs with. */
import { existsSync, readdirSync, readFileSync } from "node:fs"
import path from "node:path"
import { describeFlow, type Flow } from "./flow.ts"
import { record, text } from "./util.ts"

export type Rule = { action: string; resource: string; effect: "allow" | "ask" | "deny" }
export type ModelRef = { providerID: string; id: string; variant?: string }
export type Role = {
  id: string
  name: string
  description: string
  color?: string
  model?: ModelRef
  body: string
  permissions: Rule[]
}
export type Roles = Map<string, Role>

export function frontmatter(source: string) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!match) return { block: "", data: {} as Record<string, unknown>, body: source.trim() }
  const data: unknown = Bun.YAML.parse(match[1])
  return { block: match[0], data: record(data) ? data : {}, body: source.slice(match[0].length).trim() }
}

function isRule(value: unknown): value is Rule {
  if (!record(value) || typeof value.action !== "string" || typeof value.resource !== "string") return false
  return value.effect === "allow" || value.effect === "ask" || value.effect === "deny"
}

function modelRef(value: unknown): ModelRef | undefined {
  const match = text(value)?.match(/^([^/]+)\/([^#]+)(?:#(.+))?$/)
  if (!match) return undefined
  return match[3] ? { providerID: match[1], id: match[2], variant: match[3] } : { providerID: match[1], id: match[2] }
}

export function playbook(root: string, id: string) {
  return path.join(root, id, "agent.md")
}

export function loadRole(root: string, id: string): Role {
  const { data, body } = frontmatter(readFileSync(playbook(root, id), "utf8"))
  return {
    id,
    name: text(data.name) ?? id,
    description: text(data.description) ?? id,
    color: text(data.color),
    model: modelRef(data.model),
    body,
    permissions: Array.isArray(data.permissions) ? data.permissions.filter(isRule) : [],
  }
}

export function loadRoles(root: string): Roles {
  const ids = readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(path.join(root, entry.name, "agent.md")))
    .map((entry) => entry.name)
  return new Map(ids.map((id) => [id, loadRole(root, id)]))
}

export function system(root: string, role: Role, roles: Roles, flow: Flow) {
  const shared = readFileSync(path.join(root, "CREW.md"), "utf8").trim()
  const roster = [...roles.values()].map((r) => `- \`${r.id}\` (${r.name}): ${r.description}`).join("\n")
  return [
    shared,
    `## The crew\n\n${roster}`,
    `## Task pipeline\n\n${describeFlow(flow)}`,
    `## Your role: ${role.name}\n\n${role.body}`,
  ].join("\n\n")
}
