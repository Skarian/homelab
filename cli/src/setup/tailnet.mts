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
  check(typeof result?.access_token === 'string' && result.access_token.trim(), 'Tailscale returned no usable OAuth access token.')
}

export class Tailnet implements Issuer {
  console = 'https://login.tailscale.com/admin/settings/trust-credentials'
  io: IO
  suffix: string
  node: string
  login: string
  sso: boolean
  token?: string

  static async inspect(io: IO, env?: Environment) {
    return new Tailnet(io, await signIns.tailscale(io), env)
  }

  private constructor(io: IO, status: Data, env?: Environment) {
    this.io = io
    this.suffix = status.CurrentTailnet.MagicDNSSuffix
    this.node = status.Self.ID
    this.login = status.User?.[status.Self.UserID]?.LoginName ?? ''
    this.sso = env?.get('LAB_SSO') === 'true'
    check(/^[a-z0-9-]+\.ts\.net$/.test(this.suffix), 'The active tailnet has no usable MagicDNS suffix. Check Tailscale DNS settings.')
    check(!env?.get('PLATFORM_TAILNET') || env.get('PLATFORM_TAILNET') === this.suffix,
      'The active MagicDNS suffix differs from PLATFORM_TAILNET. Switch to the configured tailnet in Tailscale.')
  }

  async api(action: string, path: string, method: HttpOptions['method'] = 'GET', data?: Data) {
    check(this.token, 'Authorize Tailscale before managing trust credentials.')
    return this.io.request(host, '/api/v2/' + path, {
      method, data, bearer: this.token, accept: [200, 201, 204], headers: { Accept: 'application/json' },
      activity: 'Tailscale · ' + action + '...', reason: 'Tailscale could not ' + action + '.',
    })
  }

  // Never send the policy back. Only the expected tag names can appear in
  // the diagnostics, even if the policy includes unrelated personal devices.
  private async checkTags(staging: boolean) {
    const io = this.io
    const tags = [federation.production[2], ...slots.enrollment[2], ...slots.appliances[2]]
    if (staging) tags.push(federation.staging[2])
    for (;;) {
      const policy = await this.api('read tag owners', 'tailnet/-/acl')
      const owners = policy?.tagOwners ?? {}
      check(owners && typeof owners === 'object' && !Array.isArray(owners), 'Tailscale returned an invalid tagOwners section.')
      const missing = tags.filter(tag => !Object.hasOwn(owners, tag))
      const issuer = slots.appliances[2][0]
      const appliances = ['tag:homelab-pdm', 'tag:homelab-pbs', ...(this.sso ? ['tag:homelab-idp'] : [])]
        .filter(tag => !Array.isArray(owners[tag]) || !owners[tag].includes(issuer))
      // The enrollment client carries both tags, but requests just one per host.
      // Tailscale requires explicit ownership when requesting a subset.
      const enrollment = slots.enrollment[2].filter(tag => !Array.isArray(owners[tag]) ||
        !slots.enrollment[2].some(owner => owners[tag].includes(owner)))
      if (!missing.length && !appliances.length && !enrollment.length) return
      const message = [
        ...(missing.length ? ['Missing in tagOwners   ' + missing.join(', ')] : []),
        ...(appliances.length ? ['Add ' + issuer + ' as owner of   ' + appliances.join(', ')] : []),
        ...enrollment.map(tag => 'Add "' + tag + '" to the owners of "' + tag + '" so enrollment can request that tag alone.'),
      ].join('\n')
      io.diagnostics.failure('Check Tailscale tag owners', message)
      io.guide('https://login.tailscale.com/admin/acls',
        message + '\n\nMerge the missing entries into the existing tagOwners object and save. Keep your other rules.',
        'Tailscale policy needs attention')
      await io.confirm('Check the saved tags again with the same key?', {
        active: 'Check again', inactive: 'Stop setup', cancelMessage: message + '\n' + (io.cancelHint ?? 'Setup stopped.'),
      })
    }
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
      '   Keep your existing rules. Review any broad grants before enabling the lab.',
      '2. Confirm MagicDNS, HTTPS certificates and Serve are enabled',
      ...(staging ? ['3. Replace tester@example.org with your authorized tester login'] : []),
    ].join('\n'), 'Tailscale policy')
    for (const policy of policies) io.log(policy)
    io.guide('https://login.tailscale.com/admin/settings/keys', [
      'Create a 1-day Tailscale API key for setup.',
      'Setup checks your device and reads tag owners before creating any Tailscale credentials.',
      'It stays in memory during this run and is never saved. Revoke it when finished.',
    ].join('\n'), 'Temporary Tailscale API key')
    this.token = await io.ask('Paste the temporary Tailscale API key', { hidden: true })
    check(/^tskey-api-[A-Za-z0-9_-]+$/.test(this.token), 'Expected a Tailscale API key starting with tskey-api-.')
    const spin = io.spin('Verifying Tailscale API key...')
    try {
      const device = await this.api('verify this device', 'device/' + encodeURIComponent(this.node))
      check(device?.nodeId === this.node, 'The Tailscale device ID does not match the local node ID.')
      check(typeof device.name === 'string' && device.name.replace(/\.$/, '').endsWith('.' + this.suffix),
        'The device name returned by Tailscale does not end with the active MagicDNS suffix.')
      spin.done('Tailscale API key verified')
    } catch (err) {
      spin.fail('Tailscale API key check failed')
      throw err
    }
    await this.checkTags(staging)
  }

  async lookup(name: string) {
    const rows = (await this.api('list existing trust credentials', 'tailnet/-/keys?all=true'))?.keys
    check(Array.isArray(rows) && rows.every(row => typeof row?.id === 'string' && idPattern.test(row.id)),
      'Tailscale returned an invalid credential list. Check trust credentials before retrying.')
    const matches = rows.filter((row: Data) => row.description === name && !row.invalid)
    check(matches.length <= 1, 'Found ' + matches.length + ' active Tailscale credentials with the same setup label. Check trust credentials.')
    return matches[0]?.id
  }

  async details(id: string, label: string) {
    check(typeof id === 'string' && idPattern.test(id), 'Invalid Tailscale credential identifier.')
    return this.api('read ' + label, 'tailnet/-/keys/' + id)
  }

  async issue(slot: string, name: string) {
    const [, scopes, tags] = slots[slot]
    const label = (slot === 'appliances' ? 'the dashboard' : 'the enrollment') + ' OAuth client for ' + tags.join(', ')
    const created = await this.api('create ' + label, 'tailnet/-/keys', 'POST', { keyType: 'client', scopes, tags, description: name })
    check(typeof created?.id === 'string' && idPattern.test(created.id), 'Tailscale returned no valid client ID after creating ' + label + '.')
    const { id, key } = created
    check(typeof key === 'string' && key, 'Tailscale returned no client secret after creating ' + label + '.')
    const details = await this.details(id, label)
    const problems = []
    if (details?.description !== name) problems.push('The setup label changed.')
    if (details?.keyType !== 'client') problems.push('The credential type must be client.')
    if (details?.invalid) problems.push('Tailscale marked the credential as invalid.')
    for (const [field, expected] of [['scopes', scopes], ['tags', tags]] as const) {
      const actual = details?.[field]
      if (!Array.isArray(actual) || actual.some(v => typeof v !== 'string'))
        problems.push('Missing or invalid ' + field + '.')
      else if (stable([...actual].sort()) !== stable([...expected].sort())) {
        const missing = expected.filter(v => !actual.includes(v))
        problems.push('Expected ' + field + ' ' + expected.join(', ') + '. ' +
          (missing.length ? 'Missing ' + missing.join(', ') + '. ' : '') +
          'Received ' + actual.length + ' entries, including ' + actual.filter(v => !expected.includes(v)).length + ' unexpected.')
      }
    }
    check(!problems.length, 'Unexpected Tailscale client permissions for ' + label + '.\n' + problems.join('\n'))
    await verifyClient(this.io, id, key)
    return { id, values: { 'client-id': id, 'client-secret': key } }
  }

  async retire(id: string) {
    check(idPattern.test(id), 'Unexpected Tailscale client ID.')
    await this.api('revoke the previous OAuth client', 'tailnet/-/keys/' + id, 'DELETE')
  }

  async federation(env: Environment) {
    const [client, audience, tag] = federation[env.name]
    const target = 'GitHub Actions trust for ' + env.name + ' (' + tag + ')'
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
      id = (await this.api('create ' + target, 'tailnet/-/keys', 'POST', { ...spec, description: label })).id
    }
    const actual = await this.details(id, target)
    const mismatches = Object.entries(spec).filter(([k, v]) => stable(actual?.[k]) !== stable(v)).map(([k]) => k)
    if (actual?.invalid) mismatches.push('credential is invalid')
    if (!actual?.audience) mismatches.push('missing audience')
    else if (env.get(audience) && env.get(audience) !== actual.audience) mismatches.push('audience differs from ' + audience)
    check(!mismatches.length, `Check Tailscale trust for ${env.name}. Mismatches in ${mismatches.join(', ')}.`)
    await env.setVariable(client, id)
    await env.setVariable(audience, actual.audience)
  }

  async apply(journal: Journal, env: Environment, staging?: Environment, rotate = false) {
    const complete = Object.values(slots).every(([title]) => clientFields.every(k => journal.vault.get(title, k)))
    const targets = staging ? [env, staging] : [env]
    const saved = journal.state.trust ??= {}
    const binding = (e: Environment) => federation[e.name].slice(0, 2).map(k => e.get(k))
    if (rotate || !complete || targets.some(e => !binding(e).every(Boolean) || stable(saved[e.name]) !== stable(binding(e)))) {
      await this.authorize(!!staging)
      for (const target of targets) {
        await this.io.stage('Checking GitHub Actions trust for ' + target.name + '...', () => this.federation(target))
        saved[target.name] = binding(target)
      }
    }
    await this.io.working('Checking Tailscale clients and saving credentials...', () =>
      issue(journal, this, Object.entries(slots).map(([slot, [title]]) => [slot, title, clientFields]), rotate))
    await env.setVariable('PLATFORM_TAILNET', this.suffix)
  }

  async finalize(journal: Journal) {
    for (const [slot, [title]] of Object.entries(slots)) await retire(journal, this, slot, title)
  }
}
