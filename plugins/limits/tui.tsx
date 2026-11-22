import { Plugin } from "@opencode/plugin/tui"
import { Show, createEffect, createMemo, createSignal, onCleanup, untrack } from "solid-js"
import { useTerminalDimensions as useDimensions } from "@opentui/solid"

// OpenCode Go allowance, straight from the official usage endpoint.
const USAGE_URL = "https://opencode.ai/zen/go/v1/usage"
const POLL_MS = 60_000
const FETCH_TIMEOUT_MS = 10_000
const OK_AT = 50
const WARN_AT = 75
const DANGER_AT = 90
const COLUMN_WIDTH = 10
const BAR_WIDTH = 7
const TICK_MS = 30_000

type Window = { percent: number; status: string; resetsAt: string }
type Usage = { rolling?: Window; weekly?: Window; monthly?: Window }
type State =
  | { kind: "loading" }
  | { kind: "noauth" }
  | { kind: "error"; message: string }
  | { kind: "ready"; usage: Usage }

const WINDOWS = [
  { key: "rolling", short: "5h" },
  { key: "weekly", short: "wk" },
  { key: "monthly", short: "mo" },
] as const

function percentLabel(percent: number) {
  if (percent <= 0) return "0%"
  if (percent < 1) return "<1%"
  return `${Math.round(percent)}%`
}

function shortReset(iso: string, now: number) {
  if (!iso) return ""
  const diff = new Date(iso).getTime() - now
  if (!Number.isFinite(diff)) return ""
  if (diff <= 0) return "now"
  const minutes = Math.ceil(diff / 60_000)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.ceil(minutes / 60)
  if (hours < 48) return `${hours}h`
  return `${Math.ceil(hours / 24)}d`
}

function bar(fraction: number) {
  const cells = Math.max(0, Math.min(1, fraction)) * BAR_WIDTH
  const filled = Math.round(cells)
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled)
}

function levelColor(window: Window, theme: any) {
  if (window.status === "rate-limited" || window.percent >= DANGER_AT) return theme.text.feedback.error.base
  if (window.percent >= WARN_AT) return theme.text.feedback.warning.base
  if (window.percent >= OK_AT) return theme.text.base
  return theme.text.feedback.success.base
}

async function readGoKey(client: any): Promise<string | undefined> {
  const credentials = await client.credential.list()
  const active = (integrationID: string) =>
    credentials.find((entry: any) => entry.integrationID === integrationID && entry.active)?.value
  const value = active("opencode") ?? active("opencode-go")
  if (value?.type === "oauth") return value.access?.length > 0 ? value.access : undefined
  return value?.type === "key" && value.key?.length > 0 ? value.key : undefined
}

function parseWindow(value: any): Window | undefined {
  if (typeof value !== "object" || value === null) return
  if (typeof value.percent !== "number" || !Number.isFinite(value.percent)) return
  return {
    status: typeof value.status === "string" ? value.status : "ok",
    percent: Math.max(0, Math.min(100, value.percent)),
    resetsAt: typeof value.resetsAt === "string" ? value.resetsAt : "",
  }
}

function parseUsage(body: any): Usage {
  const usage = body?.usage ?? {}
  const out: Usage = {}
  for (const { key } of WINDOWS) {
    const parsed = parseWindow(usage[key])
    if (parsed) (out as any)[key] = parsed
  }
  if (!out.rolling && !out.weekly && !out.monthly) throw new Error("unexpected usage response")
  return out
}

function createUsagePolling(context: any, enabled: () => boolean = () => true) {
  const [state, setState] = createSignal<State>({ kind: "loading" })
  const [now, setNow] = createSignal(Date.now())
  let disposed = false
  let inFlight: Promise<void> | undefined

  const run = async () => {
    if (!enabled()) return
    try {
      const key = await readGoKey(context.client)
      if (disposed) return
      if (!key) {
        setState({ kind: "noauth" })
        return
      }
      const response = await fetch(USAGE_URL, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const usage = parseUsage(await response.json())
      if (disposed) return
      setState({ kind: "ready", usage })
    } catch (error) {
      if (disposed) return
      setState({
        kind: "error",
        message: error instanceof Error ? error.message : "usage unavailable",
      })
    } finally {
      context.renderer.requestRender?.()
    }
  }

  const refresh = () => {
    if (inFlight) return inFlight
    inFlight = run().finally(() => {
      inFlight = undefined
    })
    return inFlight
  }

  untrack(() => void refresh())

  createEffect(() => {
    if (enabled()) untrack(() => void refresh())
  })

  const poll = setInterval(() => void refresh(), POLL_MS)
  const tick = setInterval(() => setNow(Date.now()), TICK_MS)
  const stopEvents = context.data.listen(({ details }: any) => {
    if (
      details.type === "session.usage.updated" ||
      details.type === "session.step.ended" ||
      details.type === "session.model.selected" ||
      details.type === "session.execution.succeeded"
    ) {
      void refresh()
    }
  })

  onCleanup(() => {
    disposed = true
    clearInterval(poll)
    clearInterval(tick)
    stopEvents()
  })

  return { state, now, refresh }
}

function Column(props: { short: string; window?: Window; now: number; theme: any }) {
  const percent = () => (props.window ? percentLabel(props.window.percent) : "--")
  const reset = () => {
    if (!props.window) return ""
    if (props.window.status === "rate-limited") return "blocked"
    return shortReset(props.window.resetsAt, props.now)
  }
  const foot = createMemo(() => {
    const value = `${percent()} · ${reset()}`
    return value.replace(/ · $/, "")
  })

  return (
    <box flexDirection="column" width={COLUMN_WIDTH} flexShrink={0}>
      <text fg={props.theme.text.muted} wrapMode="none" truncate>
        {`${props.short} `}
        <span style={{ fg: props.window ? levelColor(props.window, props.theme) : props.theme.text.muted }}>
          {bar((props.window?.percent ?? 0) / 100)}
        </span>
      </text>
      <text fg={props.window ? levelColor(props.window, props.theme) : props.theme.text.muted} wrapMode="none" truncate>
        {foot()}
      </text>
    </box>
  )
}

function SidebarLimits(props: { context: any }) {
  const context = props.context
  const { state, now } = createUsagePolling(context)

  const gauges = createMemo(() => {
    const current = state()
    if (current.kind !== "ready") return []
    return WINDOWS.map(({ key, short }) => ({ short, window: current.usage[key] }))
  })

  const fallback = createMemo(() => {
    const current = state()
    if (current.kind === "loading") return "loading…"
    if (current.kind === "error") return current.message
    if (current.kind === "noauth") return "not signed in"
    return ""
  })

  return (
    <box flexDirection="column" border borderStyle="single" paddingLeft={1} paddingRight={1}>
      <box flexDirection="row" height={1}>
        <text fg={context.theme.text.base} attributes={1}>
          Limits
        </text>
      </box>
      <Show
        when={gauges().length > 0}
        fallback={
          <text fg={context.theme.text.muted} wrapMode="none" truncate>
            {fallback()}
          </text>
        }
      >
        <box flexDirection="row" gap={1}>
          {gauges().map((gauge: any) => (
            <Column short={gauge.short} window={gauge.window} now={now()} theme={context.theme} />
          ))}
        </box>
      </Show>
    </box>
  )
}

function FooterLimits(props: { context: any }) {
  const context = props.context
  const dimensions = useDimensions()
  const hidden = createMemo(() => dimensions().width <= 120)
  const { state } = createUsagePolling(context, hidden)

  const worst = createMemo(() => {
    const current = state()
    if (current.kind !== "ready") return undefined
    let top: { label: string; percent: number } | undefined
    for (const { key, short } of WINDOWS) {
      const window = current.usage[key]
      if (!window) continue
      if (!top || window.percent > top.percent) top = { label: short, percent: window.percent }
    }
    return top
  })

  return (
    <Show when={hidden() && worst()}>
      <text fg={context.theme.text.muted} wrapMode="none" flexShrink={0}>
        {`Limits · ${worst()!.label} ${percentLabel(worst()!.percent)}`}
      </text>
    </Show>
  )
}

export default Plugin.define({
  id: "user.limits",
  setup(context) {
    const sidebar = context.ui.slot({
      append: "sidebar.content",
      render: () => <SidebarLimits context={context} />,
    })
    const footer = context.ui.slot({
      append: "prompt.footer.status",
      render: () => <FooterLimits context={context} />,
    })
    return () => {
      sidebar()
      footer()
    }
  },
})
