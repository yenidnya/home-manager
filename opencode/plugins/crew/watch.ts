/** Watches OpenCode events: which crew members work, what waits for the human, and the contact's alert. */
import { type Crew, type Member, deliver } from "./crew.ts"
import { changed, live, type Need } from "./live.ts"
import { featureDir, readState } from "./state.ts"
import { record } from "./util.ts"

type Event = { id: string; type: string; data: unknown }
type Data = Record<string, unknown>
type Stall = Omit<Need, "owner" | "member">

function question(form: Data) {
  const first = Array.isArray(form.fields) && record(form.fields[0]) ? form.fields[0].title : undefined
  return typeof first === "string" && first ? first : form.title
}

const stalls: Record<string, (data: Data, eventID: string) => Stall | undefined> = {
  "permission.asked": (data) => {
    if (typeof data.sessionID !== "string") return undefined
    const resources = Array.isArray(data.resources) ? data.resources.join(", ") : ""
    const what = `waits for approval of ${data.action}: ${resources}`
    return { id: String(data.id), sessionID: data.sessionID, what, failure: false }
  },
  "form.created": (data) => {
    const form = record(data.form) ? data.form : undefined
    if (typeof form?.sessionID !== "string") return undefined
    return { id: String(form.id), sessionID: form.sessionID, what: `asks: ${question(form)}`, failure: false }
  },
  "session.execution.failed": (data, eventID) => {
    if (typeof data.sessionID !== "string") return undefined
    const error = record(data.error) ? data.error.message : "unknown error"
    return { id: eventID, sessionID: data.sessionID, what: `stopped on an error: ${error}`, failure: true }
  },
}

// A subagent's stall belongs to the crew member that started it.
async function ownerOf(crew: Crew, sessionID: string): Promise<{ owner: string; member: Member } | undefined> {
  const session = await crew.ctx.session.get({ sessionID }).catch(() => undefined)
  const value = session?.metadata?.crew
  if (record(value) && typeof value.feature === "string" && typeof value.role === "string") {
    const member = { feature: value.feature, role: value.role, ...(typeof value.task === "string" ? { task: value.task } : {}) }
    return { owner: sessionID, member }
  }
  return session?.parentID ? ownerOf(crew, session.parentID) : undefined
}

async function tellContact(crew: Crew, need: Need) {
  const { member } = need
  if (member.role === crew.flow.contact) return
  const contact = readState(featureDir(crew.worklogs, member.feature))?.members[crew.flow.contact]
  if (!contact) return
  const { title } = await crew.ctx.session.get({ sessionID: need.sessionID })
  const who = member.task ? `${member.role} of ${member.task}` : member.role
  const body = `Blocked: the ${who} ${need.what}. The human answers in its session "${title}" (${need.sessionID}).`
  await deliver(crew, contact, { from: member, to: { feature: member.feature, role: crew.flow.contact }, body })
}

async function stalled(crew: Crew, stall: Stall) {
  // Every plugin instance sees the same event, so only the first one to claim it reports it.
  if (live.claimed.has(stall.id)) return
  live.claimed.add(stall.id)
  const found = await ownerOf(crew, stall.sessionID)
  if (!found) return
  const need = { ...stall, ...found }
  live.needs.set(need.id, need)
  changed()
  await tellContact(crew, need)
}

function resolve(match: (need: Need) => boolean) {
  for (const [id, need] of live.needs) if (match(need)) live.needs.delete(id)
  changed()
}

function work(sessionID: string, busy: boolean) {
  const before = live.busy.has(sessionID)
  if (busy) live.busy.add(sessionID)
  else live.busy.delete(sessionID)
  if (before !== busy && live.crew.has(sessionID)) changed()
}

const resolvers: Record<string, (data: Data) => void> = {
  "permission.replied": (data) => resolve((need) => need.id === data.requestID),
  "form.replied": (data) => resolve((need) => need.id === data.id),
  "form.cancelled": (data) => resolve((need) => need.id === data.id),
  "session.execution.started": (data) => {
    work(String(data.sessionID), true)
    resolve((need) => need.failure && need.sessionID === data.sessionID)
  },
  "session.execution.succeeded": (data) => work(String(data.sessionID), false),
  "session.execution.interrupted": (data) => work(String(data.sessionID), false),
  "session.idle": (data) => work(String(data.sessionID), false),
  "session.deleted": (data) => resolve((need) => need.sessionID === data.sessionID || need.owner === data.sessionID),
}

async function observe(crew: Crew, event: Event) {
  const data = record(event.data) ? event.data : {}
  resolvers[event.type]?.(data)
  if (event.type === "session.execution.failed") work(String(data.sessionID), false)
  const stall = stalls[event.type]?.(data, event.id)
  if (stall) await stalled(crew, stall)
}

export function watch(crew: Crew) {
  const controller = new AbortController()
  const { signal } = controller
  const types = [...Object.keys(stalls), ...Object.keys(resolvers)]
  void (async () => {
    for await (const event of crew.ctx.event.subscribe({ types: types as never[], signal }))
      await observe(crew, event as unknown as Event).catch((error) => console.error(error))
  })().catch((error) => signal.aborted || console.error(error))
  return () => controller.abort()
}
