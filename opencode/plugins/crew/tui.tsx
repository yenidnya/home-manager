/** @jsxImportSource @opentui/solid */
/** Crew in the terminal: the roster beside each crew session, what needs the human, and a jump to any member. */
import "@opentui/solid"
import { createSignal, For, Show } from "solid-js"
import { Plugin } from "@opencode/plugin/tui"
import { CrewRpc, type FeatureView, type MemberView, type NeedView, type Overview } from "./rpc.ts"

type Context = Plugin.Context
type Option = { title: string; value: string; description: string; category: string }

const label = (seat: { role: string; task?: string }) => (seat.task ? `${seat.role} ${seat.task}` : seat.role)
const glyph = (member: MemberView) => (member.needs ? "!" : member.busy ? "●" : "○")
const state = (member: MemberView) => (member.needs ? "needs you" : member.busy ? "working" : "idle")

function featureOf(overview: Overview, sessionID: string | undefined) {
  if (!sessionID) return undefined
  const holds = (feature: FeatureView) =>
    feature.members.some((member) => member.sessionID === sessionID) || feature.needs.some((need) => need.sessionID === sessionID)
  return overview.features.find(holds)
}

function taskLine(feature: FeatureView) {
  const active = feature.tasks.filter((task) => task.status === "active")
  const parts = active.map((task) => `${task.id} ${task.holder}${task.fails ? ` (${task.fails} fail)` : ""}`)
  const passed = feature.tasks.filter((task) => task.status === "passed").length
  return [...parts, ...(passed ? [`${passed} passed`] : [])].join(" · ")
}

function Roster(props: { feature: FeatureView }) {
  return (
    <box flexDirection="column">
      <text>crew · {props.feature.name}</text>
      <For each={props.feature.members}>
        {(member) => (
          <text>
            {glyph(member)} {label(member)} {state(member)}
          </text>
        )}
      </For>
      <Show when={props.feature.tasks.length > 0}>
        <text>{taskLine(props.feature)}</text>
      </Show>
    </box>
  )
}

function open(context: Context, sessionID: string) {
  if (context.ui.tabs.enabled()) context.ui.tabs.focus(sessionID)
  else context.ui.router.navigate({ type: "session", sessionID })
}

function needOption(feature: FeatureView, need: NeedView): Option {
  return { title: `${feature.name} · ${label(need)}`, value: `need:${need.id}`, description: need.what, category: "Needs you" }
}

function memberOption(feature: FeatureView, member: MemberView): Option {
  return { title: label(member), value: `member:${member.sessionID}`, description: state(member), category: feature.name }
}

async function choose(context: Context, overview: Overview) {
  const targets = new Map<string, string>()
  const needs = overview.features.flatMap((feature) => feature.needs.map((need) => ({ option: needOption(feature, need), sessionID: need.sessionID })))
  const members = overview.features.flatMap((feature) =>
    feature.members.map((member) => ({ option: memberOption(feature, member), sessionID: member.sessionID })),
  )
  for (const { option, sessionID } of [...needs, ...members]) targets.set(option.value, sessionID)
  if (!targets.size) return context.ui.toast.show({ title: "Crew", message: "No crew feature has started yet." })
  const picked = await context.ui.dialog.select({ title: "Crew", options: [...needs, ...members].map((entry) => entry.option) })
  const sessionID = picked ? targets.get(picked) : undefined
  if (sessionID) open(context, sessionID)
}

function announce(context: Context, need: NeedView, feature: FeatureView) {
  const message = `${feature.name} · ${label(need)} ${need.what}`
  context.ui.toast.show({ title: "Crew needs you", message, variant: "warning" })
  void context.attention.notify({ title: "Crew needs you", message, notification: { when: "blurred" } })
}

export default Plugin.define({
  id: "crew.tui",
  setup(context) {
    const [overview, setOverview] = createSignal<Overview>({ features: [] })
    const seen = new Set<string>()
    let loaded = false
    let running = false
    let again = false

    // A need the TUI first sees on start is already in the footer count, so only needs that arrive later alert.
    const take = (next: Overview) => {
      for (const feature of next.features)
        for (const need of feature.needs) {
          if (!seen.has(need.id) && loaded) announce(context, need, feature)
          seen.add(need.id)
        }
      loaded = true
      setOverview(next)
    }

    const refresh = async (): Promise<void> => {
      if (running) {
        again = true
        return
      }
      running = true
      try {
        take((await context.client.rpc(CrewRpc).overview({})) as Overview)
      } catch {
        // The server is restarting or has no crew plugin; the next change or tick tries again.
      } finally {
        running = false
        if (again) {
          again = false
          void refresh()
        }
      }
    }

    const needCount = () => overview().features.reduce((sum, feature) => sum + feature.needs.length, 0)
    const footer = () => (
      <Show when={needCount() > 0}>
        <text>crew ! {needCount()}</text>
      </Show>
    )

    const cleanups = [
      context.client.rpc(CrewRpc).events.on("changed", () => void refresh()),
      context.ui.slot({
        append: "sidebar.content",
        render: ({ sessionID }: { sessionID?: string }) => (
          <Show when={featureOf(overview(), sessionID)}>{(feature) => <Roster feature={feature()} />}</Show>
        ),
      }),
      context.ui.slot({ append: "home.footer.status", render: footer }),
      context.ui.slot({ append: "prompt.footer.status", render: footer }),
    ]
    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "crew.members",
          title: "Crew: open a member",
          group: "Crew",
          palette: true,
          slash: { name: "crew" },
          run: () => void choose(context, overview()),
        },
      ],
    }))

    // Events are live only, so a tick catches what a reconnect missed.
    const tick = setInterval(() => void refresh(), 15_000)
    void refresh()
    return () => {
      clearInterval(tick)
      for (const cleanup of cleanups) cleanup()
    }
  },
})
