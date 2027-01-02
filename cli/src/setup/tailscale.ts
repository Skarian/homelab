import { addServerRules } from './tailscale-rules.ts'

const api = 'https://api.tailscale.com/api/v2'
const rulesFormat = 'application/hujson'

export const keysPage = 'https://login.tailscale.com/admin/settings/keys'

export class Tailscale {
  readonly #token: string

  constructor(token: string) {
    this.#token = token
  }

  async updateRules(): Promise<void> {
    const current = await this.#send('GET', '/tailnet/-/acl', { Accept: rulesFormat })
    const before = await current.text()
    const after = addServerRules(before)
    if (after === before) return

    const headers = { 'Content-Type': rulesFormat }
    const check = await this.#send('POST', '/tailnet/-/acl/validate', headers, after)
    const problem = await check.text()
    if (!['', '{}'].includes(problem.trim())) throw new Error(`Tailscale: ${problem}`)
    const version = current.headers.get('ETag')
    if (!version) throw new Error('Tailscale did not say which version of the rules it sent')
    await this.#send('POST', '/tailnet/-/acl', { ...headers, 'If-Match': version }, after)
  }

  async createLogin(
    description: string,
    tag: string,
    scopes: string[],
  ): Promise<{ id: string; key: string }> {
    const login = { keyType: 'client', scopes, tags: [tag], description }
    const headers = { 'Content-Type': 'application/json' }
    const reply = await this.#send('POST', '/tailnet/-/keys', headers, JSON.stringify(login))
    return reply.json()
  }

  async deleteToken(): Promise<void> {
    const id = /^tskey-api-([^-]+)-/.exec(this.#token)?.[1]
    await this.#send('DELETE', `/tailnet/-/keys/${id}`)
  }

  async #send(
    method: string,
    path: string,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<Response> {
    const response = await fetch(api + path, {
      method,
      headers: { Authorization: `Bearer ${this.#token}`, ...headers },
      ...(body && { body }),
    })
    if (!response.ok) {
      const { message } = await response.json()
      throw new Error(`Tailscale says "${message}".`)
    }
    return response
  }
}
