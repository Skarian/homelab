import { attempt, read } from '../run.ts'

interface Field {
  label: string
  type: 'CONCEALED' | 'OTP' | 'STRING'
  value: string
}

export class Vault {
  readonly name: string
  readonly #items: Set<string>

  constructor(domain: string) {
    this.name = domain
    const description = `Passwords and keys for the homelab at ${domain}`
    const vaults = op<{ id: string; name: string }[]>('vault', 'list')
    const existing = vaults.find((vault) => vault.name === domain)
    if (!existing) {
      op('vault', 'create', domain, '--description', description)
    } else if (
      op<{ description?: string }>('vault', 'get', existing.id).description !== description
    ) {
      throw new Error(
        `1Password already has a vault named "${domain}" from something else. Rename it.`,
      )
    }
    const items = op<{ title: string }[]>('item', 'list', '--vault', domain)
    this.#items = new Set(items.map((item) => item.title))
  }

  has(title: string): boolean {
    return this.#items.has(title)
  }

  save(title: string, fields: Field[]): void {
    const item = JSON.stringify({ title, category: 'SECURE_NOTE', fields })
    const command = ['op', 'item', 'create', '-', '--vault', this.name, '--format=json']
    const [program = 'op', ...args] =
      process.platform === 'win32' ? command : ['sh', '-c', 'cat | "$@"', 'sh', ...command]
    const result = attempt(program, args, { input: item, stdio: ['pipe', 'pipe', 'inherit'] })
    if (result.status !== 0) throw new Error(`1Password didn't save "${title}".`)
    this.#items.add(title)
  }

  read(title: string, label: string): string {
    const item = op<{ fields: Field[] }>('item', 'get', title, '--vault', this.name, '--reveal')
    const field = item.fields.find((candidate) => candidate.label === label)
    if (!field?.value) throw new Error(`"${title}" in 1Password has no "${label}".`)
    return field.value
  }
}

function op<Reply>(...args: string[]): Reply {
  return JSON.parse(read('op', ...args, '--format=json'))
}
