import { Plugin } from "@opencode/plugin/tui"
import { RGBA } from "@opentui/core"

type Node = any
type Rect = { x: number; y: number; w: number; h: number }

const SEPARATOR = "│"
const FRAME = { tl: "╭", tr: "╮", bl: "╰", br: "╯", h: "─", v: "│" }

function get(node: Node, key: string): any {
  try {
    return node?.[key]
  } catch {
    return undefined
  }
}

function isText(node: Node) {
  return typeof node?.plainText === "string"
}

function kids(node: Node): Node[] {
  return (node?.getChildren?.() ?? node?.children ?? []).filter((k: Node) => k && !k.isDestroyed)
}

function isSlotStub(node: Node) {
  return typeof node?.id === "string" && node.id.startsWith("slot-layout")
}

function realKids(node: Node) {
  return kids(node).filter((k) => !isSlotStub(k))
}

function find(root: Node, test: (node: Node) => boolean, limit = 10): Node | undefined {
  if (!root || root.isDestroyed) return
  if (test(root)) return root
  if (limit <= 0) return
  for (const kid of kids(root)) {
    const hit = find(kid, test, limit - 1)
    if (hit) return hit
  }
  return
}

function rectOf(node: Node): Rect {
  return {
    x: get(node, "screenX") ?? get(node, "x") ?? 0,
    y: get(node, "screenY") ?? get(node, "y") ?? 0,
    w: get(node, "width") ?? 0,
    h: get(node, "height") ?? 0,
  }
}

function mix(a: RGBA, b: RGBA, weight: number) {
  const blend = (x: number, y: number) => Math.round((x * (1 - weight) + y * weight) * 255)
  return RGBA.fromInts(blend(a.r, b.r), blend(a.g, b.g), blend(a.b, b.b), 1)
}

/** The tab strip: a one-row container at the top holding equally tall tab pills. */
function findStrip(root: Node, width: number) {
  return find(
    root,
    (node) => {
      const h = get(node, "height")
      const w = get(node, "width") ?? 0
      if (h !== 1 || (get(node, "screenY") ?? get(node, "y")) !== 0 || w < Math.min(40, width)) return false
      const items = realKids(node).filter((k) => get(k, "height") === 1 && (get(k, "width") ?? 0) >= 2)
      return items.length >= 2
    },
    8,
  )
}

/** The session sidebar: the rightmost tall column. */
function findSidebar(root: Node, width: number) {
  return find(
    root,
    (node) => {
      const r = rectOf(node)
      return r.w >= 24 && r.w <= 60 && r.h >= 12 && r.x > width / 2 && r.x + r.w >= width - 1
    },
    8,
  )
}

export default Plugin.define({
  id: "user.chrome",
  setup(context) {
    const renderer = context.renderer as any
    const fns = renderer.postProcessFns as Array<(buffer: any, dt: number) => void> | undefined
    if (!Array.isArray(fns)) return

    const paint = (buffer: any, x: number, y: number, ch: string, fg: RGBA, bg: RGBA, attr = 0) => {
      if (x < 0 || y < 0 || x >= renderer.width || y >= renderer.height) return
      buffer.setCell(x, y, ch, fg, bg, attr)
    }

    const drawFrame = (buffer: any, rect: Rect, fg: RGBA, bg: RGBA) => {
      const { x, y, w, h } = rect
      if (w < 2 || h < 2) return
      for (let i = 0; i < w; i++) {
        paint(buffer, x + i, y, i === 0 ? FRAME.tl : i === w - 1 ? FRAME.tr : FRAME.h, fg, bg)
        paint(buffer, x + i, y + h - 1, i === 0 ? FRAME.bl : i === w - 1 ? FRAME.br : FRAME.h, fg, bg)
      }
      for (let j = 1; j < h - 1; j++) {
        paint(buffer, x, y + j, FRAME.v, fg, bg)
        paint(buffer, x + w - 1, y + j, FRAME.v, fg, bg)
      }
    }

    const drawTitledFrame = (buffer: any, rect: Rect, title: string, fg: RGBA, labelFg: RGBA, bg: RGBA) => {
      const { x, y, w, h } = rect
      if (w < 6 || h < 2) return
      const chars = Array.from(title)
      const room = Math.max(0, w - 6)
      const label = chars.length > room ? chars.slice(0, Math.max(0, room - 1)).join("") + "…" : title
      const labelWidth = Array.from(label).length
      const trail = Math.max(0, w - 5 - labelWidth)

      paint(buffer, x, y, FRAME.tl, fg, bg)
      paint(buffer, x + 1, y, FRAME.h, fg, bg)
      paint(buffer, x + 2, y, "┐", fg, bg)
      Array.from(label).forEach((ch, index) => paint(buffer, x + 3 + index, y, ch, labelFg, bg, 1))
      paint(buffer, x + 3 + labelWidth, y, "┌", fg, bg)
      for (let i = 0; i < trail; i++) paint(buffer, x + 4 + labelWidth + i, y, FRAME.h, fg, bg)
      paint(buffer, x + w - 1, y, FRAME.tr, fg, bg)

      for (let i = 0; i < w; i++) {
        paint(buffer, x + i, y + h - 1, i === 0 ? FRAME.bl : i === w - 1 ? FRAME.br : FRAME.h, fg, bg)
      }
      for (let j = 1; j < h - 1; j++) {
        paint(buffer, x, y + j, FRAME.v, fg, bg)
        paint(buffer, x + w - 1, y + j, FRAME.v, fg, bg)
      }
    }

    const draw = (buffer: any) => {
      const theme = context.theme
      const line = theme.border.base as RGBA
      const base = theme.background.base as RGBA
      // Frames sit behind content, so keep them quieter than the theme border.
      const frameColor = mix(line, base, 0.45)
      const width = renderer.width

      // Tab separators.
      const strip = findStrip(renderer.root, width)
      if (strip) {
        const items = realKids(strip).filter((k) => !isText(k) && get(k, "height") === 1)
        const stripBg = (get(strip, "backgroundColor") as RGBA | undefined) ?? base
        items.forEach((pill, index) => {
          const pillWidth = get(pill, "width") ?? 0
          if (index === 0 || pillWidth < 6) return
          const x = (get(pill, "screenX") ?? 0) + 1
          const leftBg = (get(items[index - 1], "backgroundColor") as RGBA | undefined) ?? stripBg
          const rightBg = (get(pill, "backgroundColor") as RGBA | undefined) ?? stripBg
          // Clear one cell each side so the running-tab pulse cannot bleed across the divider.
          paint(buffer, x - 1, 0, " ", line, leftBg)
          paint(buffer, x, 0, SEPARATOR, line, rightBg)
          paint(buffer, x + 1, 0, " ", line, rightBg)
        })
      }

      // Sidebar title frame: the rows above the scrolling section list.
      const sidebar = findSidebar(renderer.root, width)
      if (sidebar) {
        const outer = rectOf(sidebar)
        let column: Node = sidebar
        for (let i = 0; i < 4; i++) {
          const only = realKids(column)
          if (only.length !== 1) break
          column = only[0]
        }
        const list = realKids(column).find((k) => (get(k, "height") ?? 0) > outer.h * 0.5)
        const listRect = list ? rectOf(list) : undefined
        const listTop = listRect ? listRect.y : outer.y + 3
        const titleHeight = Math.max(0, listTop - outer.y)
        if (titleHeight >= 3) {
          // Same left edge and width as the sections below it.
          const x = listRect && listRect.w >= 20 ? listRect.x : outer.x
          const w = listRect && listRect.w >= 20 ? Math.max(20, listRect.w - 1) : outer.w
          drawFrame(buffer, { x, y: outer.y, w, h: titleHeight }, frameColor, base)

          // Clear the host's wrapped title rows and draw it as one line inside the frame.
          const title = find(column, (n) => typeof n?.id === "string" && n.id.startsWith("title_shimmer"), 4)
          const label = (typeof title?.plainText === "string" ? title.plainText : "").replace(/\s+/g, " ").trim()
          for (let row = outer.y + 1; row < outer.y + titleHeight - 1; row++) {
            for (let i = 1; i < w - 1; i++) paint(buffer, x + i, row, " ", frameColor, base)
          }
          if (label) {
            const room = w - 3
            const chars = Array.from(label)
            const clipped: string =
              chars.length > room ? `${chars.slice(0, Math.max(0, room - 1)).join("")}…` : label
            for (let i = 1; i < w - 1; i++) paint(buffer, x + i, outer.y + 1, " ", frameColor, base)
            Array.from(clipped).forEach((ch: string, index: number) => {
              paint(buffer, x + 2 + index, outer.y + 1, ch, theme.text.base as RGBA, base, 1)
            })
          }
        }
      }

      // Section accents: repaint a card's frame in its own colour.
      const registry = (globalThis as any).__chromeAccents as Map<any, { title: string; rgb: [number, number, number] }> | undefined
      if (registry) {
        for (const [node, entry] of registry) {
          if (!node || node.isDestroyed) continue
          const rect = rectOf(node)
          if (rect.w < 6 || rect.h < 2) continue
          if (rect.x + rect.w <= 0 || rect.y + rect.h <= 0 || rect.x >= renderer.width || rect.y >= renderer.height) continue
          const accent = RGBA.fromInts(entry.rgb[0], entry.rgb[1], entry.rgb[2], 255)
          const cardBg = (get(node, "backgroundColor") as RGBA | undefined) ?? base
          drawTitledFrame(buffer, rect, entry.title, accent, theme.text.base as RGBA, cardBg)
        }
      }

      // The skin paints its section titles in its own post-process pass; run last next frame.
      const position = fns.indexOf(draw)
      if (position >= 0 && position !== fns.length - 1) {
        fns.splice(position, 1)
        fns.push(draw)
      }
    }

    fns.push(draw)

    return () => {
      const index = fns.indexOf(draw)
      if (index >= 0) fns.splice(index, 1)
    }
  },
})
