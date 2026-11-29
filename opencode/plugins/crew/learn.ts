/** How the crew learns: lessons from the human's corrections, and playbook changes from each feature's retro. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { type Crew, deliver, featureMember, logLine, memberOf, roleOf, withFeature } from "./crew.ts"
import { frontmatter, loadRole, playbook } from "./roles.ts"
import { featureDir } from "./state.ts"
import { record } from "./util.ts"

type Invocation = { sessionID: string; prompt: { text: string }; delivery: "steer" | "queue" }

const reminder =
  "<crew-reminder>The human wrote this message. If it corrects your work or says how they want it done, record the lesson with crew_memo note before you act on it.</crew-reminder>"

const retroDir = (crew: Crew, feature: string) => path.join(featureDir(crew.worklogs, feature), "retro")
const proposal = (crew: Crew, feature: string, role: string) => path.join(retroDir(crew, feature), `${role}.md`)

// Typed prompts come from the human; teammates arrive as synthetic messages, which skip the prompt hook.
export async function watchHuman(crew: Crew) {
  await crew.ctx.session.hook("prompt", async (event) => {
    const session = await crew.ctx.session.get({ sessionID: event.sessionID }).catch(() => undefined)
    const role = roleOf(crew, session?.agent)
    if (!session || !role) return
    event.metadata = { ...event.metadata, crewHuman: true }
    const member = await memberOf(crew, event.sessionID)
    if (member) logLine(crew, member.feature, { from: "human", to: role, task: member.task, body: event.prompt.text })
  })
  await crew.ctx.session.hook("context", (event) => {
    if (!roleOf(crew, event.agent)) return
    const last = event.messages.at(-1)
    if (last?.role !== "user" || !record(last.metadata) || last.metadata.crewHuman !== true) return
    last.content.push({ type: "text", text: reminder })
  })
}

async function requireMember(crew: Crew, sessionID: string) {
  const member = await memberOf(crew, sessionID)
  if (!member) throw new Error("Run this in a crew session that is on a feature.")
  return member
}

function retroBrief(crew: Crew, feature: string, role: string) {
  return [
    `Retro: ${feature} is done. Follow the Retro section of your instructions.`,
    `Your playbook: ${playbook(crew.root, role)}`,
    `Your proposal: ${proposal(crew, feature, role)}`,
  ].join("\n")
}

function retro(crew: Crew) {
  return {
    name: "crew-retro",
    description: "Ask every crew role of this session's feature for up to 3 playbook changes",
    execute: async ({ sessionID }: Invocation) => {
      const { feature } = await requireMember(crew, sessionID)
      mkdirSync(retroDir(crew, feature), { recursive: true })
      await withFeature(crew, feature, async (state) => {
        for (const role of crew.roles.keys()) {
          const to = { feature, role }
          const target = await featureMember(crew, state, to)
          await deliver(crew, target, { from: { feature, role: "human" }, to, body: retroBrief(crew, feature, role) })
        }
      })
    },
  }
}

function requested(crew: Crew, text: string) {
  const names = text.trim() === "all" ? [...crew.roles.keys()] : text.split(/[\s,]+/).filter(Boolean)
  const unknown = names.filter((name) => !crew.roles.has(name))
  if (!names.length || unknown.length)
    throw new Error(`Name the roles to adopt, or all: /crew-adopt ${[...crew.roles.keys()].join(" ")}`)
  return names
}

// A proposal changes the playbook's body only. Its frontmatter stays as it is, so a retro never widens a permission.
function adopt(crew: Crew, feature: string, role: string) {
  const file = proposal(crew, feature, role)
  if (!existsSync(file)) return false
  const body = frontmatter(readFileSync(file, "utf8")).body
  if (!body) return false
  const target = playbook(crew.root, role)
  const { block } = frontmatter(readFileSync(target, "utf8"))
  writeFileSync(target, `${block.trimEnd()}\n\n${body}\n`)
  crew.roles.set(role, loadRole(crew.root, role))
  return true
}

function adoption(crew: Crew) {
  return {
    name: "crew-adopt",
    description: "Adopt retro proposals of this session's feature into the playbooks, e.g. /crew-adopt pm qa, or all",
    execute: async ({ sessionID, prompt, delivery }: Invocation) => {
      const { feature } = await requireMember(crew, sessionID)
      const roles = requested(crew, prompt.text)
      const adopted = roles.filter((role) => adopt(crew, feature, role))
      const missing = roles.filter((role) => !adopted.includes(role))
      await crew.ctx.agent.reload()
      const lines = [
        `The human adopted the retro proposals of: ${adopted.join(", ") || "none"}.`,
        ...(missing.length ? [`No proposal for: ${missing.join(", ")}.`] : []),
        `The playbooks are changed in ${crew.root} and not committed. Tell the human in one line to review them with git diff, commit them, and run /reload so every crew session uses them.`,
      ]
      await crew.ctx.session.synthetic({ sessionID, text: lines.join("\n"), description: "crew adopt", delivery })
    },
  }
}

export const commands = (crew: Crew) => [retro(crew), adoption(crew)]
