import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { check, IO, sha256, type Data, type HttpOptions } from '../io.mts'
import { signIns } from '../sessions.mts'
import { Environment } from '../github.mts'
import { Journal, stable } from '../vault.mts'
import { issue, retire, type Issuer } from './issuance.mts'

export const slots: Record<string, [string, string[], string[]]> = {
  enrollment: ['tailscale', ['auth_keys', 'devices:core:read'], ['tag:homelab', 'tag:homelab-test']],
  appliances: ['dashboards', ['auth_keys'], ['tag:homelab-issuer']],
}
export const clientFields = ['client-id', 'client-secret']
export const federation = {
  production: ['TAILSCALE_FEDERATED_CLIENT_ID', 'TAILSCALE_FEDERATED_AUDIENCE', 'tag:ci'],
  staging: ['STAGING_CLIENT_ID', 'STAGING_AUDIENCE', 'tag:backup-staging'],
}
const host = 'api.tailscale.com'
const idPattern = /^[A-Za-z0-9_-]+$/

export async function verifyClient(io: IO, client: string, secret: string) {
  const result = await io.request(host, '/api/v2/oauth/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: new URLSearchParams({ client_id: client, client_secret: secret, grant_type: 'client_credentials' }).toString(),
    reason: 'Tailscale client check failed. Run homelab credentials rotate tailscale if needed.',
  })
  check(result.access_token, 'Tailscale returned no access token.')
}

export class Tailnet implements Issuer {
  console = 'https://login.tailscale.com/admin/settings/trust-credentials'
  io: IO
  suffix: string
  node: string
  login: string
  token?: string

  constructor(io: IO, env?: Environment) {
    this.io = io
    const status = signIns.tailscale(io)
    this.suffix = status.CurrentTailnet.MagicDNSSuffix
    this.node = status.Self.ID
    this.login = status.User?.[status.Self.UserID]?.LoginName ?? ''
    check(/^[a-z0-9-]+\.ts\.net$/.test(this.suffix) &&
      (!env?.get('PLATFORM_TAILNET') || env.get('PLATFORM_TAILNET') === this.suffix),
      'Switch to the configured MagicDNS tailnet in the Tailscale app.')
  }

  async api(path: string, method: HttpOptions['method'] = 'GET', data?: Data) {
    check(this.token, 'Authorize Tailscale before managing trust credentials.')
    return this.io.request(host, '/api/v2/' + path, { method, data, bearer: this.token, accept: [200, 201, 204],
      reason: 'Tailscale refused the request. Check your tailnet tags and admin access.' })
  }

  async authorize(staging = false) {
    if (this.token) return
    const io = this.io
    const policies: string[] = []
    for (const doc of staging ? ['operations.md', 'staging.md'] : ['operations.md']) {
      const raw = readFileSync(join(io.cwd, 'docs', doc), 'utf8').replaceAll('\r\n', '\n')
      for (const [, policy] of raw.matchAll(/```jsonc?\n(.*?)\n```/gs)) {
        if (policy.includes('tagOwners')) policies.push(policy.replaceAll('owner@example.com', this.login || '<owner login>'))
      }
    }
    io.note([
      '1. Open https://login.tailscale.com/admin/acls and merge any missing homelab rules below',
      '   (keep your existing private rules and remove conflicting broad grants)',
      '2. Confirm MagicDNS, HTTPS certificates and Serve are enabled',
      ...(staging ? ['3. Replace tester@example.org with your authorized tester login'] : []),
    ].join('\n'), 'Tailscale policy')
    for (const policy of policies) io.log(policy)
    io.guide('https://login.tailscale.com/admin/settings/keys', [
      'Create a 1-day Tailscale API key for setup.',
      'It stays in memory during this run and is never saved. Revoke it when finished.',
    ].join('\n'), 'Temporary Tailscale API key')
    this.token = await io.ask('Paste the temporary Tailscale API key', { hidden: true })
    check(/^tskey-api-[A-Za-z0-9_-]+$/.test(this.token), 'Expected a Tailscale API key starting with tskey-api-.')
    const spin = io.spin('Verifying Tailscale API key...')
    try {
      const device = await this.api('device/' + encodeURIComponent(this.node))
      check(device.nodeId === this.node && device.name.replace(/\.$/, '').endsWith('.' + this.suffix),
        'This API key cannot verify your current device in the selected tailnet.')
      spin.done('Tailscale API key verified')
    } catch (err) {
      spin.fail('Tailscale API key check failed')
      throw err
    }
  }

  async lookup(name: string) {
    const rows = (await this.api('tailnet/-/keys?all=true')).keys
    const matches = rows.filter((row: Data) => row.description === name && !row.invalid)
    check(matches.length <= 1 && (!matches.length || idPattern.test(matches[0].id)), 'Invalid or duplicate Tailscale credential descriptions.')
    return matches[0]?.id
  }

  async details(id: string) {
    check(typeof id === 'string' && idPattern.test(id), 'Invalid Tailscale credential identifier.')
    return this.api('tailnet/-/keys/' + id)
  }

  async issue(slot: string, name: string) {
    const [, scopes, tags] = slots[slot]
    const { id, key } = await this.api('tailnet/-/keys', 'POST', { keyType: 'client', scopes, tags, description: name })
    const details = await this.details(id)
    check(details.description === name && details.keyType === 'client' &&
      stable(details.scopes.sort()) === stable([...scopes].sort()) && stable(details.tags.sort()) === stable([...tags].sort()),
      'Unexpected Tailscale client permissions.')
    await verifyClient(this.io, id, key)
    return { id, values: { 'client-id': id, 'client-secret': key } }
  }

  async retire(id: string) {
    check(idPattern.test(id), 'Unexpected Tailscale client ID.')
    await this.api('tailnet/-/keys/' + id, 'DELETE')
  }

  async federation(env: Environment) {
    const [client, audience, tag] = federation[env.name]
    const spec = { keyType: 'federated', issuer: 'https://token.actions.githubusercontent.com',
      subject: `repo:${env.github.repo}:environment:${env.name}`, scopes: ['auth_keys'], tags: [tag] }
    // GitHub permits longer names, dots and underscores. Preserve existing
    // labels when possible, and always bind the actual, unmodified subject.
    const prefix = `homelab-${env.name}-`
    const name = prefix + env.github.repo.replace('/', '-')
    const label = /^[a-zA-Z0-9-]{1,50}$/.test(name) ? name : prefix + sha256(env.github.repo).slice(0, 16)
    let id = env.get(client) || await this.lookup(label)
    if (!id) {
      check(!env.get(audience), 'Missing client ID for an existing Tailscale audience.')
      id = (await this.api('tailnet/-/keys', 'POST', { ...spec, description: label })).id
    }
    const actual = await this.details(id)
    check(Object.entries(spec).every(([k, v]) => stable(actual[k]) === stable(v)) && !actual.invalid &&
      actual.audience && (!env.get(audience) || env.get(audience) === actual.audience),
      `Check Tailscale trust for ${env.name}. Issuer, repository, environment, scope and tag must match exactly.`)
    env.setVariable(client, id)
    env.setVariable(audience, actual.audience)
  }

  async apply(journal: Journal, env: Environment, staging?: Environment, rotate = false) {
    const complete = Object.values(slots).every(([title]) => clientFields.every(k => journal.vault.get(title, k)))
    const targets = staging ? [env, staging] : [env]
    const saved = journal.state.trust ??= {}
    const binding = (e: Environment) => federation[e.name].slice(0, 2).map(k => e.get(k))
    if (rotate || !complete || targets.some(e => !binding(e).every(Boolean) || stable(saved[e.name]) !== stable(binding(e)))) {
      await this.authorize(!!staging)
      for (const target of targets) {
        await this.federation(target)
        saved[target.name] = binding(target)
      }
    }
    await issue(journal, this, Object.entries(slots).map(([slot, [title]]) => [slot, title, clientFields]), rotate)
    env.setVariable('PLATFORM_TAILNET', this.suffix)
  }

  async finalize(journal: Journal) {
    for (const [slot, [title]] of Object.entries(slots)) await retire(journal, this, slot, title)
  }
}
