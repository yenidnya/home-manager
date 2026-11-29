/** The task pipeline in flow.yaml. */
import { readFileSync } from "node:fs"
import path from "node:path"
import { record } from "./util.ts"

export type Flow = { contact: string; owner: string; stages: string[] }

function problems(flow: Flow, roles: Set<string>) {
  const { contact, owner, stages } = flow
  return [
    !roles.has(contact) && `contact ${contact} is not a role`,
    !roles.has(owner) && `owner ${owner} is not a role`,
    !stages.length && "stages is empty",
    ...stages.filter((stage) => !roles.has(stage)).map((stage) => `stage ${stage} is not a role`),
    (stages.includes(owner) || stages.includes(contact)) && "the owner and the contact cannot be stages",
    new Set(stages).size !== stages.length && "a role appears in two stages",
  ].filter((problem): problem is string => typeof problem === "string")
}

export function loadFlow(root: string, roles: Set<string>): Flow {
  const data: unknown = Bun.YAML.parse(readFileSync(path.join(root, "flow.yaml"), "utf8"))
  if (!record(data)) throw new Error("flow.yaml must be a map")
  const flow: Flow = {
    contact: String(data.contact),
    owner: String(data.owner),
    stages: Array.isArray(data.stages) ? data.stages.map(String) : [],
  }
  const found = problems(flow, roles)
  if (found.length) throw new Error(`flow.yaml: ${found.join("; ")}`)
  return flow
}

export function describeFlow(flow: Flow) {
  const [builder] = flow.stages
  return [
    `The ${flow.owner} starts each task with \`crew_task\`. The plugin then moves the task through these stages: ${flow.stages.join(" → ")}.`,
    "",
    `- Each task has its own workspace and its own ${builder} session. The ${builder} commits the task's work on the task's branch, \`crew/<feature>/<task>\`, in each repository it changes.`,
    `- \`crew_verdict\` pass moves a task to its next stage. After the last stage, the task's commits join the feature branch, \`crew/<feature>/main\`, and the ${flow.owner} hears of it.`,
    `- \`crew_verdict\` fail sends it back to the ${builder}. The task loops until every stage passes it.`,
  ].join("\n")
}
