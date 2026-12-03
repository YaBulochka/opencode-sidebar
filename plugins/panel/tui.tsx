import { Plugin } from "@opencode/plugin/tui"
import { readFileSync, readdirSync, realpathSync } from "node:fs"
import { For, Show, createMemo, createSignal, onCleanup, onMount } from "solid-js"

const TICK_MS = 1_000
const MAX_SHELLS = 3
const MAX_AGENTS = 3
const BAR_WIDTH = 6

const ACCENT = {
  cache: [125, 38, 53] as [number, number, number],
  agents: [64, 156, 170] as [number, number, number],
}

// Секции панели. Код блоков остаётся целиком — выключение только снимает регистрацию слота.
const SECTIONS = {
  system: true,
  cache: false,
  agents: true,
  shells: true,
}

function compact(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return `${value}`
}

function money(value: number) {
  if (!Number.isFinite(value) || value <= 0) return "$0"
  if (value < 0.01) return "<$0.01"
  return `$${value.toFixed(value < 1 ? 3 : 2)}`
}

function elapsed(from: number, to: number) {
  const seconds = Math.max(0, Math.round((to - from) / 1000))
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}` : `${m}:${String(s).padStart(2, "0")}`
}

function shorten(text: string, width: number) {
  const clean = text.replace(/\s+/g, " ").trim()
  if (clean.length <= width) return clean
  return `${clean.slice(0, Math.max(0, width - 1))}…`
}

type SystemSnapshot = {
  cpu?: number
  cpuTemp?: number
  cpuGHz?: number
  cpuPower?: number
  ramUsed?: number
  ramTotal?: number
  ramPercent?: number
  swapUsed?: number
  swapTotal?: number
  gpu?: number
  gpuTemp?: number
  gpuPower?: number
  vramUsed?: number
  vramTotal?: number
  vramPercent?: number
  igpu?: number
  igpuTemp?: number
  igpuPower?: number
  igpuMemUsed?: number
  igpuMemTotal?: number
  igpuActive?: boolean
  rx?: number
  tx?: number
}

type RawSample = {
  at: number
  cpuTotal: number
  cpuIdle: number
  energy?: number
  energyMax?: number
  rx: number
  tx: number
}

function readNumber(path: string) {
  try {
    const value = Number.parseFloat(readFileSync(path, "utf8").trim())
    return Number.isFinite(value) ? value : undefined
  } catch {
    return undefined
  }
}

function readText(path: string) {
  try {
    return readFileSync(path, "utf8").trim()
  } catch {
    return undefined
  }
}

const hwmonPaths = new Map<string, string>()

function hwmon(name: string) {
  const cached = hwmonPaths.get(name)
  if (cached) return cached
  try {
    for (const entry of readdirSync("/sys/class/hwmon")) {
      const dir = `/sys/class/hwmon/${entry}`
      try {
        if (readFileSync(`${dir}/name`, "utf8").trim() === name) {
          hwmonPaths.set(name, dir)
          return dir
        }
      } catch {}
    }
  } catch {}
  return
}

function realpath(path: string) {
  try {
    return realpathSync(path)
  } catch {
    return
  }
}

/** hwmon dir bound to this exact PCI device. Two amdgpu cards share the sensor name. */
function hwmonFor(device: string) {
  const target = realpath(device)
  if (!target) return
  try {
    for (const entry of readdirSync("/sys/class/hwmon")) {
      const dir = `/sys/class/hwmon/${entry}`
      if (realpath(`${dir}/device`) === target) return dir
    }
  } catch {}
  return
}

function raplDir() {
  try {
    // Package domain only: subzones (intel-rapl:0:0) report the core rail alone.
    const entry = readdirSync("/sys/class/powercap")
      .filter((value) => /^intel-rapl:\d+$/.test(value))
      .sort()[0]
    if (entry) return `/sys/class/powercap/${entry}`
  } catch {}
  return
}

const SKIP_IFACE = /^(lo|veth|docker|br-|virbr|tap|wg|tun|dummy)/

type GpuCard = {
  card: string
  dev: string
  hwmon?: string
  integrated: boolean
  vramTotal?: number
}

/**
 * Every AMD DRM card on the system. APUs borrow system memory and expose no
 * VRAM vendor, which is what separates the integrated GPU from the discrete one.
 */
function drmCards(): GpuCard[] {
  const cards: GpuCard[] = []
  let entries: string[] = []
  try {
    entries = readdirSync("/sys/class/drm")
  } catch {
    return cards
  }
  for (const entry of entries.sort()) {
    if (!/^card\d+$/.test(entry)) continue
    const dev = `/sys/class/drm/${entry}/device`
    if (readText(`${dev}/vendor`) !== "0x1002") continue
    cards.push({
      card: `/sys/class/drm/${entry}`,
      dev,
      hwmon: hwmonFor(dev),
      integrated: !readText(`${dev}/mem_info_vram_vendor`),
      vramTotal: readNumber(`${dev}/mem_info_vram_total`),
    })
  }
  return cards
}

function gpuReadings(card: GpuCard) {
  const temp = card.hwmon ? readNumber(`${card.hwmon}/temp1_input`) : undefined
  const power = card.hwmon
    ? (readNumber(`${card.hwmon}/power1_average`) ?? readNumber(`${card.hwmon}/power1_input`))
    : undefined
  const busy = readNumber(`${card.dev}/gpu_busy_percent`)
  return {
    temp: temp === undefined ? undefined : temp / 1000,
    power: power === undefined ? undefined : power / 1e6,
    busy: busy === undefined ? undefined : Math.max(0, Math.min(100, busy)),
  }
}

function gpuMemory(card: GpuCard) {
  // APUs keep their buffers in system RAM: the kernel reports that as GTT.
  const kind = card.integrated ? "gtt" : "vram"
  const used = readNumber(`${card.dev}/mem_info_${kind}_used`)
  const total = readNumber(`${card.dev}/mem_info_${kind}_total`)
  if (used === undefined || total === undefined || total <= 0) return
  return { used: used / 1024 ** 3, total: total / 1024 ** 3 }
}

function netTotals() {
  let rx = 0
  let tx = 0
  try {
    for (const iface of readdirSync("/sys/class/net")) {
      if (SKIP_IFACE.test(iface)) continue
      rx += readNumber(`/sys/class/net/${iface}/statistics/rx_bytes`) ?? 0
      tx += readNumber(`/sys/class/net/${iface}/statistics/tx_bytes`) ?? 0
    }
  } catch {}
  return { rx, tx }
}

function readCpu() {
  try {
    const line = readFileSync("/proc/stat", "utf8").split("\n")[0] ?? ""
    const parts = line.trim().split(/\s+/).slice(1).map(Number)
    const idle = (parts[3] ?? 0) + (parts[4] ?? 0)
    const total = parts.reduce((sum, value) => sum + (Number.isFinite(value) ? value : 0), 0)
    return { idle, total }
  } catch {
    return
  }
}

function readFrequency() {
  try {
    const policies = readdirSync("/sys/devices/system/cpu/cpufreq").filter((entry) => /^policy\d+$/.test(entry))
    let sum = 0
    let count = 0
    for (const entry of policies) {
      const value = readNumber(`/sys/devices/system/cpu/cpufreq/${entry}/scaling_cur_freq`)
      if (value === undefined) continue
      sum += value
      count++
    }
    if (count > 0) return sum / count / 1e6
  } catch {}
  try {
    const values = [...readFileSync("/proc/cpuinfo", "utf8").matchAll(/^cpu MHz\s*:\s*([\d.]+)/gm)].map((match) => Number(match[1]))
    if (values.length > 0) return values.reduce((sum, value) => sum + value, 0) / values.length / 1000
  } catch {}
  return
}

function readMemory() {
  try {
    const text = readFileSync("/proc/meminfo", "utf8")
    const value = (key: string) => {
      const match = new RegExp(`^${key}:\\s+(\\d+)`, "m").exec(text)
      return match ? Number(match[1]) : undefined
    }
    const total = value("MemTotal")
    const available = value("MemAvailable")
    if (total === undefined || available === undefined) return
    const used = total - available
    const swapTotal = value("SwapTotal") ?? 0
    const swapFree = value("SwapFree") ?? 0
    return {
      used: used / 1024 / 1024,
      total: total / 1024 / 1024,
      percent: (used / total) * 100,
      swapUsed: Math.max(0, swapTotal - swapFree) / 1024 / 1024,
      swapTotal: swapTotal / 1024 / 1024,
    }
  } catch {
    return
  }
}

function sampleSystem(): RawSample {
  const cpu = readCpu()
  const dir = raplDir()
  const net = netTotals()
  return {
    at: Date.now(),
    cpuTotal: cpu?.total ?? 0,
    cpuIdle: cpu?.idle ?? 0,
    energy: dir ? readNumber(`${dir}/energy_uj`) : undefined,
    energyMax: dir ? readNumber(`${dir}/max_energy_range_uj`) : undefined,
    rx: net.rx,
    tx: net.tx,
  }
}

function describe(next: RawSample, previous: RawSample | undefined): SystemSnapshot {
  const snapshot: SystemSnapshot = {}

  const cpuDir = hwmon("k10temp")
  const cpuTemp = cpuDir ? readNumber(`${cpuDir}/temp1_input`) : undefined
  if (cpuTemp !== undefined) snapshot.cpuTemp = cpuTemp / 1000

  const cpuGHz = readFrequency()
  if (cpuGHz !== undefined) snapshot.cpuGHz = cpuGHz

  const cards = drmCards()
  const main = cards.find((card) => !card.integrated) ?? [...cards].sort((a, b) => (b.vramTotal ?? 0) - (a.vramTotal ?? 0))[0]
  if (main) {
    const state = gpuReadings(main)
    if (state.temp !== undefined) snapshot.gpuTemp = state.temp
    if (state.power !== undefined) snapshot.gpuPower = state.power
    if (state.busy !== undefined) snapshot.gpu = state.busy

    const memory = gpuMemory(main)
    if (memory) {
      snapshot.vramUsed = memory.used
      snapshot.vramTotal = memory.total
      snapshot.vramPercent = (memory.used / memory.total) * 100
    }
  }

  const igpu = cards.find((card) => card.integrated && card !== main)
  if (igpu) {
    // Unused APUs sit in runtime suspend; hide the row instead of drawing zeros.
    // A card missing from /sys/class/drm (disabled in BIOS or no driver) lands here too.
    const status = readText(`${igpu.dev}/power/runtime_status`)
    if (status !== "suspended") {
      const state = gpuReadings(igpu)
      if (state.busy !== undefined || state.temp !== undefined) {
        const memory = gpuMemory(igpu)
        snapshot.igpuActive = true
        snapshot.igpu = state.busy
        snapshot.igpuTemp = state.temp
        snapshot.igpuPower = state.power
        snapshot.igpuMemUsed = memory?.used
        snapshot.igpuMemTotal = memory?.total
      }
    }
  }

  const memory = readMemory()
  if (memory) {
    snapshot.ramUsed = memory.used
    snapshot.ramTotal = memory.total
    snapshot.ramPercent = memory.percent
    snapshot.swapUsed = memory.swapUsed
    snapshot.swapTotal = memory.swapTotal
  }

  if (previous) {
    const seconds = (next.at - previous.at) / 1000
    if (seconds > 0) {
      const totalDelta = next.cpuTotal - previous.cpuTotal
      const idleDelta = next.cpuIdle - previous.cpuIdle
      if (totalDelta > 0) snapshot.cpu = Math.max(0, Math.min(100, (100 * (totalDelta - idleDelta)) / totalDelta))

      if (next.energy !== undefined && previous.energy !== undefined) {
        let delta = next.energy - previous.energy
        if (delta < 0 && next.energyMax) delta += next.energyMax
        if (delta >= 0) snapshot.cpuPower = delta / 1e6 / seconds
      }

      snapshot.rx = Math.max(0, (next.rx - previous.rx) / seconds)
      snapshot.tx = Math.max(0, (next.tx - previous.tx) / seconds)
    }
  }

  return snapshot
}

function gauge(percent: number | undefined) {
  const value = Math.max(0, Math.min(100, percent ?? 0))
  const filled = Math.round((value / 100) * BAR_WIDTH)
  return "█".repeat(filled) + "░".repeat(BAR_WIDTH - filled)
}

/** GiB value, keeping a useful number of digits below one gigabyte. */
function gigabytes(value: number) {
  if (value < 1) return value.toFixed(2)
  return value < 10 ? value.toFixed(1) : value.toFixed(0)
}

function bytes(value: number | undefined) {
  if (value === undefined) return "--"
  if (value >= 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)}M`
  if (value >= 1024) return `${Math.round(value / 1024)}K`
  return `${Math.round(value)}B`
}

/** Registers a block root so the chrome plugin paints its frame in a custom colour. */
function useAccent(title: string, rgb: [number, number, number]) {
  const mine = new Set<any>()
  const registry: Map<any, any> = ((globalThis as any).__chromeAccents ??= new Map())

  const ref = (node: any) => {
    if (!node) return
    mine.add(node)
    registry.set(node, { title, rgb })
  }

  onCleanup(() => {
    for (const node of mine) registry.delete(node)
    mine.clear()
  })

  return ref
}

function System(props: { context: any }) {
  const context = props.context
  const [snapshot, setSnapshot] = createSignal<SystemSnapshot>({})
  let previous: RawSample | undefined

  onMount(() => {
    const tick = () => {
      const next = sampleSystem()
      setSnapshot(describe(next, previous))
      previous = next
    }
    tick()
    const timer = setInterval(tick, TICK_MS)
    onCleanup(() => clearInterval(timer))
  })

  const level = (percent: number | undefined) => {
    const theme = context.theme
    if (percent === undefined) return theme.text.muted
    if (percent >= 90) return theme.text.feedback.error.base
    if (percent >= 70) return theme.text.feedback.warning.base
    return theme.text.feedback.success.base
  }

  const cpuLine = createMemo(() => {
    const value = snapshot()
    const percent = value.cpu === undefined ? "--" : `${Math.round(value.cpu)}%`
    const temp = value.cpuTemp === undefined ? "" : ` · ${Math.round(value.cpuTemp)}°C`
    const ghz = value.cpuGHz === undefined ? "" : ` · ${value.cpuGHz.toFixed(1)}GHz`
    return { bar: gauge(value.cpu), text: ` ${percent}${temp}${ghz}` }
  })

  const ramLine = createMemo(() => {
    const value = snapshot()
    const used = value.ramUsed === undefined ? "--" : value.ramUsed.toFixed(0)
    const total = value.ramTotal === undefined ? "--" : value.ramTotal.toFixed(0)
    const swap =
      value.swapTotal === undefined || value.swapTotal <= 0
        ? ""
        : ` · ${value.swapUsed!.toFixed(1)}/${value.swapTotal.toFixed(0)}G`
    return { bar: gauge(value.ramPercent), text: ` ${used}/${total}G${swap}` }
  })

  const gpuLine = createMemo(() => {
    const value = snapshot()
    const percent = value.gpu === undefined ? "--" : `${Math.round(value.gpu)}%`
    const temp = value.gpuTemp === undefined ? "" : ` · ${Math.round(value.gpuTemp)}°C`
    const vram =
      value.vramUsed === undefined || value.vramTotal === undefined
        ? ""
        : ` · ${gigabytes(value.vramUsed)}/${gigabytes(value.vramTotal)}G`
    return { bar: gauge(value.gpu), text: ` ${percent}${temp}${vram}` }
  })

  const igpuLine = createMemo(() => {
    const value = snapshot()
    const percent = value.igpu === undefined ? "--" : `${Math.round(value.igpu)}%`
    const temp = value.igpuTemp === undefined ? "" : ` · ${Math.round(value.igpuTemp)}°C`
    const mem =
      value.igpuMemUsed === undefined || value.igpuMemTotal === undefined
        ? ""
        : ` · ${gigabytes(value.igpuMemUsed)}/${gigabytes(value.igpuMemTotal)}G`
    return { bar: gauge(value.igpu), text: ` ${percent}${temp}${mem}` }
  })

  const powerLine = createMemo(() => {
    const value = snapshot()
    const cpu = value.cpuPower === undefined ? "--" : `${Math.round(value.cpuPower)}W`
    const gpu = value.gpuPower === undefined ? "--" : `${Math.round(value.gpuPower)}W`
    const igpu =
      value.igpuActive && value.igpuPower !== undefined
        ? ` · ${value.igpuPower < 10 ? value.igpuPower.toFixed(1) : Math.round(value.igpuPower)}W`
        : ""
    return `${cpu} · ${gpu}${igpu}`
  })

  const netLine = createMemo(() => {
    const value = snapshot()
    return `↓${bytes(value.rx)} · ↑${bytes(value.tx)}`
  })

  return (
    <Show when={snapshot().cpu !== undefined || snapshot().ramPercent !== undefined}>
      <box flexDirection="column" gap={0}>
        <text fg={context.theme.text.base} attributes={1}>
          System
        </text>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {"CPU "}
          <span style={{ fg: level(snapshot().cpu) }}>{cpuLine().bar}</span>
          {cpuLine().text}
        </text>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {"RAM "}
          <span style={{ fg: level(snapshot().ramPercent) }}>{ramLine().bar}</span>
          {ramLine().text}
        </text>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {"GPU "}
          <span style={{ fg: level(snapshot().gpu) }}>{gpuLine().bar}</span>
          {gpuLine().text}
        </text>
        <Show when={snapshot().igpuActive}>
          <text fg={context.theme.text.muted} wrapMode="none" truncate>
            {"GPU "}
            <span style={{ fg: level(snapshot().igpu) }}>{igpuLine().bar}</span>
            {igpuLine().text}
          </text>
        </Show>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {"PWR "}
          {powerLine()}
        </text>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {"NET "}
          {netLine()}
        </text>
      </box>
    </Show>
  )
}

function Cache(props: { context: any; sessionID: string }) {
  const context = props.context
  const ref = useAccent("Cache", ACCENT.cache)

  const totals = createMemo(() => {
    const messages = context.data.session.message.list(props.sessionID) ?? []
    let read = 0
    let write = 0
    let input = 0
    let output = 0
    let tps = 0
    for (const message of messages) {
      if (message?.type !== "assistant" || !message.tokens) continue
      const tokens = message.tokens
      read += tokens.cache?.read ?? 0
      write += tokens.cache?.write ?? 0
      input += tokens.input ?? 0
      output += tokens.output ?? 0
      const start = message.time?.firstToken ?? message.time?.created
      const end = message.time?.completed ?? message.time?.streamed
      if (start && end && end > start) tps = (tokens.output ?? 0) / ((end - start) / 1000)
    }
    const denominator = read + input
    return {
      read,
      hit: denominator > 0 ? Math.round((read / denominator) * 100) : undefined,
      write,
      input,
      output,
      tps,
    }
  })

  const cost = createMemo(() => context.data.session.cost(props.sessionID) ?? 0)

  onMount(() => {
    void context.data.session.message.sync(props.sessionID)
    const stop = context.data.listen(({ details }: any) => {
      if (details.type === "session.usage.updated" || details.type === "session.execution.succeeded") {
        void context.data.session.message.sync(props.sessionID)
      }
    })
    onCleanup(stop)
  })

  const hasData = createMemo(() => {
    const value = totals()
    return value.read > 0 || value.write > 0 || value.input > 0 || value.output > 0
  })

  const hitLine = createMemo(() => {
    const value = totals()
    const hit = value.hit === undefined ? "--" : `${value.hit}%`
    const read = compact(value.read)
    const write = value.write > 0 ? ` · w ${compact(value.write)}` : ""
    return `hit ${hit} · r ${read}${write}`
  })

  const costLine = createMemo(() => {
    const value = totals()
    const tps = value.tps > 0 ? ` · ${value.tps.toFixed(1)} tok/s` : ""
    return `${money(cost())}${tps}`
  })

  return (
    <Show when={hasData()}>
      <box ref={ref} flexDirection="column" gap={0}>
        <text fg={context.theme.text.base} attributes={1}>
          Cache
        </text>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {hitLine()}
        </text>
        <text fg={context.theme.text.muted} wrapMode="none" truncate>
          {costLine()}
        </text>
      </box>
    </Show>
  )
}

/** Collapsed/expanded flag for a section. Persisted when the host exposes storage. */
function useOpenState(context: any, key: string, initial: boolean) {
  try {
    const store = context.storage?.store
    if (typeof store === "function") {
      const [state, update] = store(key, { initial: { open: initial } })
      if (state && typeof update === "function") {
        return {
          open: () => state.open === true,
          toggle: () => {
            void update((draft: any) => {
              draft.open = !draft.open
            }).catch?.((error: any) => console.error("Failed to persist agents sidebar state", error))
          },
        }
      }
    }
  } catch {}

  // Older hosts without plugin storage: expand anyway, just without persistence.
  const [value, setValue] = createSignal(initial)
  return {
    open: value,
    toggle: () => setValue((current) => !current),
  }
}

function Agents(props: { context: any; sessionID: string }) {
  const context = props.context
  const ref = useAccent("Agents", ACCENT.agents)
  const [now, setNow] = createSignal(Date.now())
  const view = useOpenState(context, "agents", false)

  const children = createMemo(() => {
    const id = props.sessionID
    const root = context.data.session.root(id)
    const family: string[] = context.data.session.family(root) ?? []
    const direct = family.filter((child) => context.data.session.get(child)?.parentID === id)
    const list = direct.length > 0 ? direct : family.filter((child) => child !== root)
    return list.map((child) => context.data.session.get(child)).filter((session: any) => session && session.id !== props.sessionID)
  })

  const sorted = createMemo(() =>
    [...children()].sort((a: any, b: any) => {
      const rank = (session: any) => (context.data.session.status(session.id) === "running" ? 0 : 1)
      return rank(a) - rank(b) || (b.time?.updated ?? 0) - (a.time?.updated ?? 0)
    }),
  )

  const visible = createMemo(() => (view.open() ? sorted() : sorted().slice(0, MAX_AGENTS)))

  const total = createMemo(() => children().length)

  const focus = (id: string) => {
    try {
      if (context.ui.tabs.enabled()) {
        context.ui.tabs.focus(id)
        return
      }
    } catch {}
    context.ui.router.navigate({ type: "session", sessionID: id })
  }

  onMount(() => {
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    const stop = context.data.listen(({ details }: any) => {
      const id = details?.data?.sessionID
      if (!id) return
      if (details.type === "session.created" || details.type === "session.idle" || details.type === "session.updated") {
        void context.data.session.sync(id)
      }
    })
    onCleanup(() => {
      clearInterval(timer)
      stop()
    })
  })

  const glyph = (session: any) => {
    if (context.data.session.status(session.id) === "running") return "▶"
    if (session.outcome === "failed") return "✗"
    if (session.outcome === "interrupted") return "■"
    return "✓"
  }

  const color = (session: any) => {
    const theme = context.theme
    if (context.data.session.status(session.id) === "running") return theme.text.feedback.info.base
    if (session.outcome === "failed") return theme.text.feedback.error.base
    if (session.outcome === "interrupted") return theme.text.feedback.warning.base
    return theme.text.feedback.success.base
  }

  const label = (session: any, width = 18) =>
    shorten(session.title || session.agent || session.id.slice(-6), width)

  const time = (session: any) => {
    const start = session.time?.busy ?? session.time?.created ?? 0
    const end =
      context.data.session.status(session.id) === "running"
        ? now()
        : (session.time?.idle ?? session.time?.updated ?? now())
    return elapsed(start, end)
  }

  const tokens = (session: any) => {
    const usage = session.tokens
    if (!usage) return ""
    return compact((usage.input ?? 0) + (usage.output ?? 0))
  }

  const model = (session: any) => {
    const id = session.model?.id
    return id ? shorten(String(id), 18) : ""
  }

  const spend = (session: any) => {
    const usage = session.tokens
    const cost = money(context.data.session.cost(session.id) ?? session.cost ?? 0)
    if (!usage) return cost
    return `↑${compact(usage.input ?? 0)} ↓${compact(usage.output ?? 0)} · ${cost}`
  }

  const detail = (session: any) =>
    [session.agent, model(session), spend(session)].filter((part) => !!part).join(" · ")

  return (
    <Show when={total() > 0}>
      <box ref={ref} flexDirection="column" gap={0}>
        <box flexDirection="row" gap={1} onMouseDown={view.toggle}>
          <text fg={context.theme.text.base} flexShrink={0}>
            {view.open() ? "▼" : "▶"}
          </text>
          <text fg={context.theme.text.base} attributes={1} flexGrow={1} wrapMode="none" truncate>
            {`Agents · ${total()}`}
          </text>
        </box>
        <For each={visible()}>
          {(session: any) => (
            <box flexDirection="column" gap={0} onMouseUp={() => focus(session.id)}>
              <box flexDirection="row" gap={1}>
                <text fg={color(session)} flexShrink={0}>
                  {glyph(session)}
                </text>
                <text fg={context.theme.text.muted} flexGrow={1} wrapMode="none" truncate>
                  {label(session, view.open() ? 28 : 18)}
                </text>
                <text fg={context.theme.text.muted} flexShrink={0}>
                  {time(session)}
                </text>
                <Show when={!view.open()}>
                  <text fg={context.theme.text.faint ?? context.theme.text.muted} flexShrink={0}>
                    {tokens(session)}
                  </text>
                </Show>
              </box>
              <Show when={view.open()}>
                <text fg={context.theme.text.faint ?? context.theme.text.muted} wrapMode="none" truncate>
                  {`  ${detail(session)}`}
                </text>
              </Show>
            </box>
          )}
        </For>
        <Show when={!view.open() && total() > MAX_AGENTS}>
          <text fg={context.theme.text.muted} wrapMode="none" truncate onMouseDown={view.toggle}>
            {`… ещё ${total() - MAX_AGENTS} — развернуть`}
          </text>
        </Show>
        <Show when={view.open()}>
          <text fg={context.theme.text.muted} wrapMode="none" truncate onMouseDown={view.toggle}>
            {"▲ свернуть"}
          </text>
        </Show>
      </box>
    </Show>
  )
}

function Shells(props: { context: any; sessionID: string }) {
  const context = props.context
  const [now, setNow] = createSignal(Date.now())

  const location = createMemo(() => context.data.session.get(props.sessionID)?.location ?? context.location)
  const shells = createMemo(() => {
    const list = context.data.shell.list(location()) ?? []
    return [...list]
      .sort((a: any, b: any) => {
        const rank = (shell: any) => (shell.status === "running" ? 0 : 1)
        return rank(a) - rank(b) || (b.time?.started ?? 0) - (a.time?.started ?? 0)
      })
      .slice(0, MAX_SHELLS)
  })
  const total = createMemo(() => (context.data.shell.list(location()) ?? []).length)

  onMount(() => {
    void context.data.shell.sync(location())
    const timer = setInterval(() => setNow(Date.now()), TICK_MS)
    const stop = context.data.listen(({ details }: any) => {
      if (details.type.startsWith("shell.")) void context.data.shell.sync(location())
    })
    onCleanup(() => {
      clearInterval(timer)
      stop()
    })
  })

  const glyph = (shell: any) =>
    shell.status === "running" ? "▶" : shell.status === "exited" && (shell.exit ?? 0) === 0 ? "✓" : "✗"

  const color = (shell: any) => {
    const theme = context.theme
    if (shell.status === "running") return theme.text.feedback.info.base
    if (shell.status === "exited" && (shell.exit ?? 0) === 0) return theme.text.feedback.success.base
    return theme.text.feedback.error.base
  }

  return (
    <Show when={shells().length > 0}>
      <box flexDirection="column" gap={0} onMouseUp={() => context.keymap.dispatch("terminal.toggle")}>
        <text fg={context.theme.text.base} attributes={1}>
          {`Shells · ${total()}`}
        </text>
        <For each={shells()}>
          {(shell: any) => (
            <box flexDirection="row" gap={1}>
              <text fg={color(shell)} flexShrink={0}>
                {glyph(shell)}
              </text>
              <text fg={context.theme.text.muted} flexGrow={1} wrapMode="none" truncate>
                {shorten(shell.command.split("\n")[0] ?? "", 14)}
              </text>
              <text fg={context.theme.text.faint ?? context.theme.text.muted} flexShrink={0}>
                {shell.status === "running"
                  ? elapsed(shell.time?.started ?? 0, now())
                  : shell.status === "exited"
                    ? `exit ${shell.exit ?? 0}`
                    : shell.status}
              </text>
            </box>
          )}
        </For>
        <Show when={total() > MAX_SHELLS}>
          <text fg={context.theme.text.muted} wrapMode="none" truncate>
            {`… ещё ${total() - MAX_SHELLS}`}
          </text>
        </Show>
      </box>
    </Show>
  )
}

export default Plugin.define({
  id: "user.panel",
  setup(context) {
    const slots: Array<() => void> = []

    if (SECTIONS.system) {
      slots.push(
        context.ui.slot({
          append: "sidebar.content",
          render: () => <System context={context} />,
        }),
      )
    }

    if (SECTIONS.cache) {
      slots.push(
        context.ui.slot({
          append: "sidebar.content",
          render: (input) => <Cache context={context} sessionID={input.sessionID} />,
        }),
      )
    }

    if (SECTIONS.agents) {
      slots.push(
        context.ui.slot({
          append: "sidebar.content",
          render: (input) => <Agents context={context} sessionID={input.sessionID} />,
        }),
      )
    }

    if (SECTIONS.shells) {
      slots.push(
        context.ui.slot({
          append: "sidebar.content",
          render: (input) => <Shells context={context} sessionID={input.sessionID} />,
        }),
      )
    }

    return () => {
      for (const dispose of slots) dispose()
    }
  },
})
