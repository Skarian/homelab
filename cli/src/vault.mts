import { randomInt } from 'node:crypto'
import { check, decode, hex, IO, Stop, type Data, type Strings } from './io.mts'
import { opAccessError } from './sessions.mts'

export const metadata = 'homelab-setup'
export const opId = /^[a-z0-9]{26}$/
export const vaultName = /^[A-Za-z0-9][A-Za-z0-9_. -]{0,79}$/
const visible = new Set(['email', 'owner', 'client-id', 'public-key', 'access-key-id', 'homelab-test'])
const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
export const password = () => Array.from({ length: 48 }, () => alphabet[randomInt(alphabet.length)]).join('')

// Label operations separately from the arguments. IO retains sanitized
// provider errors while successful credentials remain in memory.
const operations = ['vault list', 'vault get', 'vault create', 'item list', 'item get', 'item create', 'item edit', 'item delete']

export async function op(io: IO, args: string[], data?: unknown, env?: Strings) {
  const command = operations.find(name => name === args[0] + ' ' + args[1])
  const many = command === 'item get' && args[2] === '-'
  const label = many ? 'op item get - (batch)' : command ? 'op ' + command : 'operation'
  const reason = `1Password ${label} failed.`
  const raw = await io.run('op', [...args, '--format=json'], {
    data, env, reason, noInput: command === 'item create' && data === undefined,
    failure(stderr, code) {
      const access = !env && opAccessError(stderr, code)
      if (access) return new Stop(reason + ' ' + access.message, access.code, access.exit, access.guidance)
      if (many && /(?:isn['’]t|is not) an item|could(?:n['’]t| not) (?:find|get) item|item not found|invalid item (?:id|reference)/i.test(stderr))
        return new Stop(reason + ' 1Password could not resolve an item from the vault listing. Check for changed items and CLI input compatibility before retrying.', 'provider')
      return new Stop(reason + ' Check account access, vault permissions and CLI limits before retrying.', 'provider')
    },
  })
  if (many) {
    const items = batch(raw)
    io.diagnostics.protectFields(items)
    return items
  }
  const invalid = `Invalid JSON response from 1Password ${label}.`
  const value = decode(raw, invalid)
  io.diagnostics.protectFields(value)
  check(value && typeof value === 'object' && Array.isArray(value) === (args[1] === 'list'), invalid)
  return value
}

// The CLI can return an array or successive, possibly pretty-printed JSON
// objects. Split only between documents, never inside a quoted field.
export function batch(raw: string): Data[] {
  const entries: Data[] = []
  let depth = 0, start = 0, quoted = false
  const error = 'Invalid JSON response from 1Password op item get - (batch).'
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

// Match op read op://vault/item/field across all sections. A field whose
// ID and label both match still counts once. Edit that same object in place.
function matchingFields(item: Data, label: string): Data[] {
  check(Array.isArray(item.fields), 'Missing 1Password field list.')
  return item.fields.filter((f: Data) => f.label === label || f.id === label)
}

function field(item: Data, label: string) {
  const matches = matchingFields(item, label)
  check(matches.length <= 1, 'Multiple 1Password fields match ' + label + '. Check labels and IDs across all sections.')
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
    }
  }

  static async open(io: IO, name: string, vaults: Data[], titles: string[]) {
    const vault = new Vault(io, name, vaults, titles)
    if (vault.id && vault.titles.size) await vault.load()
    return vault
  }

  private async index(): Promise<Strings> {
    check(this.id && opId.test(this.id), 'Invalid vault identity.')
    const result: Strings = {}
    for (const row of await op(this.io, ['item', 'list', '--vault', this.id, '--include-archive'])) {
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

  private async fetch(title: string, id: string) {
    check(this.id && opId.test(id), 'Invalid 1Password identity.')
    return this.verify(title, id, await op(this.io, ['item', 'get', id, '--vault', this.id, '--reveal']))
  }

  async load() {
    check(this.id, 'Missing 1Password vault.')
    const index = await this.index()
    const ids = Object.values(index)
    const entries: Data[] = ids.length ? await op(this.io, ['item', 'get', '-', '--vault', this.id, '--reveal'],
      ids.map(id => ({ id, vault: { id: this.id } }))) : []
    check(entries.length === ids.length && new Set(entries.map(e => e.title)).size === ids.length &&
      entries.every(e => Object.hasOwn(index, e.title)), 'The selected lab entries changed while reading the vault. Retry setup.')
    this.items = Object.fromEntries(entries.map(e => [e.title, this.verify(e.title, index[e.title], e)]))
  }

  async create() {
    if (this.id) return
    this.id = (await op(this.io, ['vault', 'create', this.name, '--description', 'Managed by homelab setup'])).id
    const matches = (await op(this.io, ['vault', 'list'])).filter((v: Data) => v.name.toLowerCase() === this.name.toLowerCase())
    check(this.id && opId.test(this.id) && matches.length === 1 && matches[0].id === this.id &&
      matches[0].name === this.name && (!this.titles.size || !Object.keys(await this.index()).length),
      'Check the newly created 1Password vault.')
  }

  get(title: string, label: string) {
    check(this.titles.has(title), 'Unknown vault entry.')
    return readField(this.items[title], label)
  }

  // Report only names from the lab schema, never provider-supplied data.
  duplicates(schema: Record<string, string[]>) {
    return Object.entries(schema).flatMap(([title, labels]) => {
      const item = this.items[title]
      return item ? labels.filter(key => matchingFields(item, key).length > 1).map(key => title + '/' + key) : []
    })
  }

  async put(title: string, values: Strings) {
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
      check((await this.fetch(title, id)).version === old.version, 'Another process edited the vault. Retry against fresh values.')
      const out = await op(this.io, ['item', 'edit', id, '--vault', this.id, '--reveal'], item)
      check(out.id === id, 'Unexpected item after edit.')
    } else {
      check(!(await this.index())[title], 'Another process created an item. Retry.')
      id = (await op(this.io, ['item', 'create', '-', '--vault', this.id, '--reveal'], item)).id
      const rows: Data[] = await op(this.io, ['item', 'list', '--vault', this.id, '--include-archive'])
      const same = rows.filter(row => row.title.toLowerCase() === title)
      if (same.length > 1 && same.some(row => row.id === id)) {
        // Two computers created this entry together. Withdraw only the one
        // from this request, so neither computer is stuck on a duplicate.
        await this.io.run('op', ['item', 'delete', id, '--vault', this.id], {
          reason: 'Could not remove the duplicate ' + this.name + '/' + title + ' created by this setup. Check that vault before retrying.' })
        throw new Stop('Another computer is setting up this lab. This computer kept none of its ' + title +
          ' changes. Finish there, or rerun setup here once that one has stopped.', 'conflict')
      }
      check(same.length === 1 && same[0].id === id, 'Cannot confirm a unique vault entry.')
    }
    const saved = await this.fetch(title, id)
    check(Object.entries(values).every(([k, v]) => readField(saved, k) === v),
      'Readback failed for ' + title + '. Check vault history before continuing.')
    this.items[title] = saved
    return true
  }
}

export class Journal {
  vault: Vault
  state: Data
  constructor(vault: Vault, repo: string, domain: string, move?: (state: Data) => void) {
    this.vault = vault
    const raw = vault.get(metadata, 'receipts')
    check(raw || !vault.items[metadata], 'The setup receipt is missing. Recover the original item.')
    const target = { repo, domain }
    this.state = raw ? decode(raw, 'Invalid setup receipt.') : { target }
    move?.(this.state)
    check(stable(this.state.target) === stable(target), 'This vault belongs to a different lab or repository.')
  }

  async save(verification?: string) {
    await this.vault.io.working('Saving setup progress in 1Password...', () =>
      this.vault.put(metadata, { receipts: stable(this.state), ...(verification && { 'homelab-check': verification }) }))
  }

  async begin(groups: string[], staging: boolean): Promise<Data> {
    const existing = this.state.rotation
    if (existing) {
      check(stable(groups) === stable(existing.groups) && staging === existing.staging, 'Resume with the same rotation groups.')
      return existing
    }
    this.state.rotation = { id: hex(16), groups, staging }
    await this.save()
    return this.state.rotation
  }

  async finish() {
    this.state.last = this.state.rotation
    delete this.state.rotation
    await this.save()
  }
}
