import { safe, safeStyled, type Data } from './io.mts'
import { pc, Table } from './vendor/ui.mts'

export interface Result {
  data: Data
  text: string
  exit?: number
}

// Marks text whose SGR color codes were produced by our own formatting helpers.
// Untrusted plain strings passed into table() or fields() are always sanitized
// with safe() so providers cannot inject ANSI sequences.
export class Styled {
  readonly text: string
  constructor(text: string) { this.text = safeStyled(text) }
  toString() { return this.text }
}

function cellText(value: unknown): string {
  if (value instanceof Styled) return value.text.replace(/\n/g, ' ')
  return safe(String(value ?? '—')).replace(/\n/g, ' ')
}

export function colors(stream: { isTTY?: boolean } = process.stdout) {
  const noColor = process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== ''
  const enabled = Boolean(stream.isTTY && !noColor && process.env.TERM !== 'dumb')
  return pc.createColors(enabled)
}

const cleanChars = {
  top: '', 'top-mid': '', 'top-left': '', 'top-right': '',
  bottom: '', 'bottom-mid': '', 'bottom-left': '', 'bottom-right': '',
  left: '', 'left-mid': '', mid: '', 'mid-mid': '',
  right: '', 'right-mid': '', middle: '  ',
}

export function table(headings: string[], rows: unknown[][], empty = 'Nothing to show.'): string {
  if (!rows.length) return safe(empty)
  const c = colors()
  const grid = new Table({
    head: headings.map(h => c.dim(safe(h))),
    chars: cleanChars,
    style: { 'padding-left': 0, 'padding-right': 0, head: [], border: [], compact: true },
  })
  for (const row of rows) grid.push(row.map(cellText))
  return grid.toString().split('\n').map(line => line.trimEnd()).join('\n')
}

export function badge(label: string, tone: 'good' | 'warn' | 'bad' | 'muted' = 'muted'): Styled {
  const c = colors()
  const clean = safe(label)
  if (tone === 'good') return new Styled(c.green(clean))
  if (tone === 'warn') return new Styled(c.yellow(clean))
  if (tone === 'bad') return new Styled(c.red(clean))
  return new Styled(c.dim(clean))
}

export function heading(title: string | Styled, subtitle?: string | Styled): string {
  const c = colors()
  const cleanTitle = c.bold(title instanceof Styled ? title.text : safeStyled(title))
  if (!subtitle) return cleanTitle
  return cleanTitle + '\n' + (subtitle instanceof Styled ? subtitle.text : c.dim(safe(subtitle)))
}

export function section(title: string, lines: string[]): string {
  const c = colors()
  return c.bold(safe(title)) + '\n' + lines.join('\n')
}

export function wrap(text: string, width = 80, indent = ''): string {
  const limit = Math.max(20, width - indent.length)
  const out: string[] = []
  for (const paragraph of safe(text).split('\n')) {
    if (!paragraph) { out.push(''); continue }
    const words = paragraph.split(/\s+/)
    let line = ''
    for (const word of words) {
      if (!line) line = word
      else if (line.length + 1 + word.length <= limit) line += ' ' + word
      else { out.push(indent + line); line = word }
    }
    if (line) out.push(indent + line)
  }
  return out.join('\n')
}

export const utc = (at: number | string | undefined) => at && Number.isFinite(new Date(at).getTime())
  ? new Date(at).toISOString().replace('T', ' ').slice(0, 16) + ' UTC' : '—'

export function relative(at: number | string | undefined): string {
  if (!at) return '—'
  const ms = new Date(at).getTime()
  if (!Number.isFinite(ms)) return '—'
  const diff = Date.now() - ms
  if (diff < 0 || diff > 14 * 86_400_000) return utc(at)
  const minutes = Math.floor(diff / 60_000)
  if (minutes < 1) return 'just now'
  if (minutes < 60) return minutes + 'm ago'
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return hours + 'h ago'
  return Math.floor(hours / 24) + 'd ago'
}

export const gib = (n?: number) => n == null ? '—' : (n / 1024 ** 3).toFixed(1) + ' GiB'

export function bytes(n?: number): string {
  if (n == null || !Number.isFinite(n)) return '—'
  if (n >= 1024 ** 3) return (n / 1024 ** 3).toFixed(2) + ' GiB'
  if (n >= 1024 ** 2) return (n / 1024 ** 2).toFixed(1) + ' MiB'
  if (n >= 1024) return (n / 1024).toFixed(1) + ' KiB'
  return n + ' B'
}

export function duration(seconds?: number): string {
  if (seconds == null || !Number.isFinite(seconds) || seconds < 0) return '—'
  const total = Math.floor(seconds)
  const days = Math.floor(total / 86_400)
  const hours = Math.floor((total % 86_400) / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  if (days > 0) return `${days}d ${hours}h`
  if (hours > 0) return `${hours}h ${minutes}m`
  if (minutes > 0) return `${minutes}m ${total % 60}s`
  return `${total}s`
}

export const percent = (p?: number) => p == null ? '—' : Math.round(p) + '%'

export function fields(rows: Data, indent = '', maxWidth?: number): string {
  const c = colors()
  const keys = Object.keys(rows)
  if (!keys.length) return ''
  const width = Math.max(...keys.map(k => safe(k).length))
  const pad = ' '.repeat(indent.length + width + 2)
  return keys.map(k => {
    const label = indent + c.dim(safe(k).padEnd(width)) + '  '
    const val = rows[k]
    if (val instanceof Styled) return label + val.text
    const text = safe(String(val ?? '—'))
    if (!maxWidth || indent.length + width + 2 + text.length <= maxWidth) return label + text
    const wrapped = wrap(text, maxWidth, pad).split('\n')
    wrapped[0] = label + wrapped[0].slice(pad.length)
    return wrapped.join('\n')
  }).join('\n')
}
