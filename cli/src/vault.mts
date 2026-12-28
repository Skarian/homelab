import { randomInt } from 'node:crypto'
import { check, decode, hex, IO, type Data, type Strings } from './io.mts'
import { opAccessError } from './sessions.mts'

export const metadata = 'homelab-setup'
export const opId = /^[a-z0-9]{26}$/
export const vaultName = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/
const visible = new Set(['email', 'owner', 'client-id', 'public-key', 'access-key-id'])
const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
export const password = () => Array.from({ length: 48 }, () => alphabet[randomInt(alphabet.length)]).join('')

export function op(io: IO, args: string[], data?: unknown, env?: Strings) {
  const reason = io.noUnlock && !env ?
    '1Password refused the operation. Desktop unlock remains disabled. Check the manual session and permissions before resuming with --no-unlock.' :
    '1Password refused the operation. Check account access, vault permissions and CLI limits before retrying.'
  // On an existing lab this may be the first desktop-authorized command.
  const desktopList = !io.noUnlock && !env && args[0] === 'vault' && args[1] === 'list'
  const raw = io.run('op', [...args, '--format=json'], { data, env, reason, failure: desktopList ? opAccessError : undefined })
  if (args[0] === 'item' && args[1] === 'get' && args[2] === '-') return batch(raw)
  return decode(raw, reason)
}

// The CLI can return an array or successive, possibly pretty-printed JSON
// objects. Split only between documents, never inside a quoted field.
export function batch(raw: string): Data[] {
  const entries: Data[] = []
  let depth = 0, start = 0, quoted = false
  const error = 'Invalid 1Password batch response.'
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i]
    if (quoted && c === '\\') { i++; continue }
    if (c === '"') quoted = !quoted
    if (quoted) continue
    if (c === '[' || c === '{') depth++
    if (c === ']' || c === '}') {
      check(depth > 0, error)
      if (--depth === 0) {
        const item = decode(raw.slice(start, i + 1), error)
        entries.push(...(Array.isArray(item) ? item : [item]))
        start = i + 1
      }
    }
  }
  check(!raw.slice(start).trim(), error)
  return entries
}

export function stable(value: unknown, spaced = false): string {
  // Match the original setup receipts, including the fingerprint input.
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const sep = spaced ? ', ' : ','
  if (Array.isArray(value)) return '[' + value.map(v => stable(v, spaced)).join(sep) + ']'
  const obj = value as Data
  return '{' + Object.keys(obj).filter(k => obj[k] !== undefined).sort()
    .map(k => JSON.stringify(k) + (spaced ? ': ' : ':') + stable(obj[k], spaced)).join(sep) + '}'
}

function field(item: Data, label: string) {
  const matches = item.fields.filter((f: Data) => f.label === label || f.id === label)
  check(matches.length <= 1 && !matches[0]?.section, 'Resolve the ambiguous or sectioned 1Password field ' + label + '.')
  return matches[0]
}

export function readField(item: Data | undefined, label: string): string {
  const value = item && field(item, label)?.value
  check(!value || typeof value === 'string', 'Unexpected 1Password field value.')
  return value || ''
}

function assign(item: Data, label: string, value: string) {
  check(typeof value === 'string' && value, 'Refusing a blank 1Password value.')
  const type = label === 'otp' ? 'OTP' : visible.has(label) ? 'STRING' : 'CONCEALED'
  let f = field(item, label)
  if (!f) {
    f = { label, type }
    if (label === 'password') Object.assign(f, { id: label, purpose: 'PASSWORD' })
    item.fields.push(f)
  }
  check(type === 'STRING' || f.type === type, 'Check the type of the 1Password field ' + label + '.')
  f.value = value
}

export function dedicated(name: string) {
  check(vaultName.test(name) && name.trim() === name && !/^(?:private|personal|employee|shared)$/i.test(name),
    'Use a named, dedicated lab vault.')
  return name
}

export class Vault {
  io: IO
  id: string | null
  name: string
  titles: Set<string>
  items: Record<string, Data> = {}

  constructor(io: IO, name: string, vaults: Data[], titles: string[]) {
    this.io = io
    this.name = dedicated(name)
    this.titles = new Set(titles)
    const matches = vaults.filter(v => v.name.toLowerCase() === name.toLowerCase())
    check(matches.length <= 1 && (!matches.length || matches[0].name === name), 'Resolve duplicate vault names or casing for ' + name + '.')
    this.id = matches[0]?.id ?? null
    if (this.id) {
      check(opId.test(this.id), 'Invalid vault identity.')
      if (this.titles.size) this.load()
    }
  }

  private index(): Strings {
    check(this.id && opId.test(this.id), 'Invalid vault identity.')
    const result: Strings = {}
    for (const row of op(this.io, ['item', 'list', '--vault', this.id, '--include-archive'])) {
      const title = row.title.toLowerCase()
      if (!this.titles.has(title)) continue
      check(title === row.title && !result[title] && (row.state ?? 'ACTIVE') === 'ACTIVE' && opId.test(row.id),
        `Resolve the duplicate, renamed or archived ${this.name}/${title} before continuing.`)
      result[title] = row.id
    }
    return result
  }

  private verify(title: string, id: string, item: Data) {
    check(item.id === id && item.vault.id === this.id && item.title === title &&
      (item.state ?? 'ACTIVE') === 'ACTIVE' && Number.isSafeInteger(item.version),
      `Unexpected identity for ${this.name}/${title}.`)
    return item
  }

  private fetch(title: string, id: string) {
    check(this.id && opId.test(id), 'Invalid 1Password identity.')
    return this.verify(title, id, op(this.io, ['item', 'get', id, '--vault', this.id, '--reveal']))
  }

  load() {
    check(this.id, 'Missing 1Password vault.')
    const index = this.index()
    const ids = Object.values(index)
    const entries: Data[] = ids.length ? op(this.io, ['item', 'get', '-', '--vault', this.id, '--reveal'],
      ids.map(id => ({ id, vault: { id: this.id } }))) : []
    check(entries.length === ids.length && new Set(entries.map(e => e.title)).size === ids.length &&
      entries.every(e => Object.hasOwn(index, e.title)), 'The selected lab entries changed while reading the vault. Retry setup.')
    this.items = Object.fromEntries(entries.map(e => [e.title, this.verify(e.title, index[e.title], e)]))
  }

  create() {
    if (this.id) return
    this.id = op(this.io, ['vault', 'create', this.name, '--description', 'Managed by homelab setup']).id
    const matches = op(this.io, ['vault', 'list']).filter((v: Data) => v.name.toLowerCase() === this.name.toLowerCase())
    check(this.id && opId.test(this.id) && matches.length === 1 && matches[0].id === this.id &&
      matches[0].name === this.name && (!this.titles.size || !Object.keys(this.index()).length),
      'Check the newly created 1Password vault.')
  }

  get(title: string, label: string) {
    check(this.titles.has(title), 'Unknown vault entry.')
    return readField(this.items[title], label)
  }

  put(title: string, values: Strings) {
    check(this.titles.has(title) && this.id && Object.keys(values).length, 'Unexpected vault write.')
    const old = this.items[title]
    const changes = Object.entries(values).filter(([k, v]) => v !== this.get(title, k))
    if (!changes.length) return false
    const item = old ? structuredClone(old) : { category: 'LOGIN', title, fields: [] }
    check(!item.files?.length && !item.passkeys?.length &&
      !item.fields.some((f: Data) => ['FILE', 'PASSKEY'].includes(f.type)),
      'Use a dedicated Login without attachments or passkeys for ' + title + '.')
    for (const [key, value] of changes) assign(item, key, value)
    let id: string
    if (old) {
      id = old.id
      check(this.fetch(title, id).version === old.version, 'Another process edited the vault. Retry against fresh values.')
      const out = op(this.io, ['item', 'edit', id, '--vault', this.id, '--reveal'], item)
      check(out.id === id, 'Unexpected item after edit.')
    } else {
      check(!this.index()[title], 'Another process created an item. Retry.')
      id = op(this.io, ['item', 'create', '-', '--vault', this.id, '--reveal'], item).id
      check(this.index()[title] === id, 'Cannot confirm a unique vault entry.')
    }
    const saved = this.fetch(title, id)
    check(Object.entries(values).every(([k, v]) => readField(saved, k) === v),
      'Readback failed for ' + title + '. Check vault history before continuing.')
    this.items[title] = saved
    return true
  }
}

export class Journal {
  vault: Vault
  state: Data
  constructor(vault: Vault, repo: string, domain: string) {
    this.vault = vault
    const raw = vault.get(metadata, 'receipts')
    check(raw || !vault.items[metadata], 'The setup receipt is missing. Recover the original item.')
    const target = { repo, domain }
    this.state = raw ? decode(raw, 'Invalid setup receipt.') : { target }
    check(stable(this.state.target) === stable(target), 'This vault belongs to a different lab or repository.')
  }

  save(verification?: string) {
    this.vault.put(metadata, { receipts: stable(this.state), ...(verification && { 'homelab-check': verification }) })
  }

  begin(groups: string[], staging: boolean): Data {
    const existing = this.state.rotation
    if (existing) {
      check(stable(groups) === stable(existing.groups) && staging === existing.staging, 'Resume with the same rotation groups.')
      return existing
    }
    this.state.rotation = { id: hex(16), groups, staging }
    this.save()
    return this.state.rotation
  }

  finish() {
    this.state.last = this.state.rotation
    delete this.state.rotation
    this.save()
  }
}
