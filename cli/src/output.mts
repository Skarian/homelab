import { safe, type Data } from './io.mts'

export interface Result {
  data: Data
  text: string
  exit?: number
}

export function table(headings: string[], rows: unknown[][]): string {
  if (!rows.length) return 'No entries.'
  const values = [headings, ...rows].map(row =>
    row.map(value => safe(String(value ?? '—')).replace(/\n/g, ' ')))
  const widths = headings.map((_, i) => Math.max(...values.map(row => row[i].length)))
  return values.map(row => row.map((cell, i) => cell.padEnd(widths[i])).join('  ').trimEnd()).join('\n')
}

export const utc = (at: number | string | undefined) => at && Number.isFinite(new Date(at).getTime())
  ? new Date(at).toISOString().replace('T', ' ').slice(0, 16) + 'Z' : '—'
export const gib = (n?: number) => n == null ? '—' : (n / 1024 ** 3).toFixed(1) + ' GiB'
export const percent = (p?: number) => p == null ? '—' : Math.round(p) + '%'
export function fields(rows: Data) {
  const keys = Object.keys(rows)
  const width = Math.max(...keys.map(k => k.length))
  return keys.map(k => k.padEnd(width) + '  ' + (rows[k] ?? '—')).join('\n')
}
