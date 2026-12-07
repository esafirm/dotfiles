// Drawing helpers the screens share.
import { drawBox, type Frame, type Key, paint, type Rect, type StyleInput, text, truncate, widthOf } from "tui"

export const style = {
  dim: { dim: true } as StyleInput,
  bold: { bold: true } as StyleInput,
  accent: { fg: 6 } as StyleInput,
  accentBold: { fg: 6, bold: true } as StyleInput,
  green: { fg: 2 } as StyleInput,
  greenBold: { fg: 2, bold: true } as StyleInput,
  yellow: { fg: 3 } as StyleInput,
  red: { fg: 1 } as StyleInput,
  redBold: { fg: 1, bold: true } as StyleInput,
  cursor: { inverse: true } as StyleInput,
}

const SPIN = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"]

/** A spinner glyph; asks for the next frame so it keeps turning. */
export function spinner(frame: Frame): string {
  frame.animate()
  return SPIN[Math.floor(frame.time / 80) % SPIN.length]!
}

export function fit(value: string, width: number): string {
  if (width <= 0) return ""
  return widthOf(value) > width ? truncate(value, width, "…") : value
}

/** Cuts from the left, so the end of a path stays readable. */
export function fitLeft(value: string, width: number): string {
  if (width <= 0) return ""
  if (widthOf(value) <= width) return value
  return "…" + value.slice(value.length - width + 1)
}

export function pad(value: string, width: number): string {
  const w = widthOf(value)
  return w >= width ? value : value + " ".repeat(width - w)
}

export function padStart(value: string, width: number): string {
  const w = widthOf(value)
  return w >= width ? value : " ".repeat(width - w) + value
}

/**
 * Draws spans left to right on one row, clipped to `rect`. On the cursor row every span is drawn
 * in the cursor style, like a focused list item.
 */
export function spans(frame: Frame, rect: Rect, y: number, parts: [string, StyleInput][], cursor: boolean) {
  if (cursor) paint(frame, { x: rect.x, y, columns: rect.columns, rows: 1 }, style.cursor)
  let x = rect.x
  const right = rect.x + rect.columns
  for (const [value, look] of parts) {
    if (x >= right) break
    const clipped = fit(value, right - x)
    x = text(frame, x, y, clipped, cursor ? style.cursor : look)
  }
}

export interface Modal {
  title: string
  lines: [string, StyleInput][]
}

/** A centered box over the screen. */
export function drawModal(frame: Frame, modal: Modal) {
  const width = Math.min(frame.rect.columns - 4, Math.max(36, ...modal.lines.map(([line]) => widthOf(line) + 4), widthOf(modal.title) + 6))
  const height = modal.lines.length + 2
  const rect: Rect = {
    x: Math.floor((frame.rect.columns - width) / 2),
    y: Math.max(1, Math.floor((frame.rect.rows - height) / 2)),
    columns: width,
    rows: height,
  }
  paint(frame, rect, {})
  const inside = drawBox(frame.cells, rect, { title: ` ${modal.title} `, border: "rounded", style: frame.styles.style(style.accent) })
  modal.lines.forEach(([line, look], i) => {
    text(frame, inside.x + 1, inside.y + i, fit(line, inside.columns - 2), look)
  })
}

/** Keys for moving a cursor through `count` rows; returns the new index or null when not a move key. */
export function moveKey(key: Key, index: number, count: number, page: number): number | null {
  const char = key.name === "char" ? key.text : ""
  let next: number
  if (key.name === "up" || char === "k") next = index - 1
  else if (key.name === "down" || char === "j") next = index + 1
  else if (key.name === "pageup" || (key.ctrl && key.base === "u")) next = index - page
  else if (key.name === "pagedown" || (key.ctrl && key.base === "d")) next = index + page
  else if (key.name === "home" || char === "g") next = 0
  else if (key.name === "end" || char === "G") next = count - 1
  else return null
  return Math.max(0, Math.min(count - 1, next))
}

/** Keeps `index` inside the `rows` visible from `top`. */
export function scrollTo(index: number, top: number, rows: number): number {
  if (index < top) return index
  if (index >= top + rows) return index - rows + 1
  return Math.max(0, top)
}

export function isChar(key: Key, ...chars: string[]): boolean {
  return key.name === "char" && !key.ctrl && !key.alt && chars.includes(key.text)
}
