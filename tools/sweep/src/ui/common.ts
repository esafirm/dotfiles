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

/** A yes/no box. It opens on No, so enter alone never goes ahead. */
export interface Confirm {
  yes: boolean
}

export function createConfirm(): Confirm {
  const confirm: Confirm = { yes: false }
  return confirm
}

/**
 * Keys for an open confirm: ←→, h l and tab move between the buttons, enter takes the focused
 * one, y and n answer straight away, esc and q are no. Returns the answer, or null while it stays open.
 */
export function confirmKey(confirm: Confirm, key: Key): boolean | null {
  if (key.name === "left" || key.name === "right" || key.name === "tab" || isChar(key, "h", "l")) {
    confirm.yes = key.name === "tab" ? !confirm.yes : key.name === "left" || isChar(key, "h")
    return null
  }
  if (key.name === "enter") return confirm.yes
  if (isChar(key, "y", "Y")) return true
  if (isChar(key, "n", "N", "q") || key.name === "escape") return false
  return null
}

export const CONFIRM_HELP = "←→ choose · enter answer · y yes · n no"

export interface Modal {
  title: string
  lines: [string, StyleInput][]
  /** Yes and No buttons under the lines, the focused one highlighted. */
  confirm?: Confirm
  /** The Yes button's label, "Yes" by default. */
  yes?: string
}

/** A centered box over the screen. */
export function drawModal(frame: Frame, modal: Modal) {
  const lines: [string, StyleInput][] = [...modal.lines]
  const yes = ` ${modal.yes ?? "Yes"} `
  const no = " No "
  const buttons = `${yes}   ${no}`
  if (modal.confirm) lines.push(["", {}], ["", {}])
  const width = Math.min(
    frame.rect.columns - 4,
    Math.max(36, ...lines.map(([line]) => widthOf(line) + 4), widthOf(modal.title) + 6, widthOf(buttons) + 4),
  )
  const height = lines.length + 2
  const rect: Rect = {
    x: Math.floor((frame.rect.columns - width) / 2),
    y: Math.max(1, Math.floor((frame.rect.rows - height) / 2)),
    columns: width,
    rows: height,
  }
  paint(frame, rect, {})
  const inside = drawBox(frame.cells, rect, { title: ` ${modal.title} `, border: "rounded", style: frame.styles.style(style.accent) })
  lines.forEach(([line, look], i) => {
    text(frame, inside.x + 1, inside.y + i, fit(line, inside.columns - 2), look)
  })
  if (modal.confirm) {
    const y = inside.y + lines.length - 1
    const x = inside.x + Math.max(1, Math.floor((inside.columns - widthOf(buttons)) / 2))
    const on: StyleInput = { bold: true, inverse: true }
    const after = text(frame, x, y, yes, modal.confirm.yes ? { ...on, fg: 1 } : style.dim) + 3
    text(frame, after, y, no, modal.confirm.yes ? style.dim : on)
  }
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
