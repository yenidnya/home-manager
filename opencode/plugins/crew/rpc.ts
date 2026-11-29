/** The crew's RPC contract: one overview of every feature for the TUI and other clients, and a change event. */
import { Rpc } from "@opencode/plugin/rpc"

export type MemberView = { role: string; task?: string; sessionID: string; title: string; busy: boolean; needs: number }
export type TaskView = { id: string; title: string; status: string; holder?: string; fails: number }
export type NeedView = { id: string; sessionID: string; role: string; task?: string; what: string }
export type FeatureView = {
  name: string
  directory: string
  updated: number
  members: MemberView[]
  tasks: TaskView[]
  needs: NeedView[]
}
export type Overview = { features: FeatureView[] }

export const CrewRpc = Rpc.define({
  id: "crew",
  methods: {
    overview: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { features: { type: "array", items: { type: "object" } } },
        required: ["features"],
      },
    },
  },
  events: {
    changed: { schema: { type: "object", additionalProperties: false } },
  },
})
