import { check, IO, sha256, type Data, type HttpOptions } from '../io.mts'
import { ensurePolicy } from './policy.mts'
import { ownerCopy, policyCopy } from './setup-copy.mts'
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

export function trustBinding(env: Environment) {
  const fields = federation[env.name].slice(0, 2).map(key => env.get(key))
  // Retain existing name-only receipts. A subject change needs fresh verification.
  if (env.github.subject !== 'repo:' + env.github.repo) fields.push(env.github.subject)
  return fields
}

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

  private policyBinding(owner: string) {
    return sha256(stable([1, this.suffix, owner, this.sso]))
  }

  needsKey(journal: Journal, env: Environment, staging?: Environment) {
    const complete = Object.values(slots).every(([title]) => clientFields.every(k => journal.vault.get(title, k)))
    const binding = this.policyBinding(journal.vault.get('dashboards', 'owner'))
    const targets = staging ? [env, staging] : [env]
    return !complete || !!journal.state.moved?.trust || !!(staging && !staging.get('STAGING_VIP')) || targets.some(target => {
      const pair = trustBinding(target)
      return !pair.every(Boolean) || stable(journal.state.trust?.[target.name]) !== stable(pair) ||
        journal.state.policy?.[target.name] !== binding
    })
  }

  private async authorize(owner: string, staging: boolean) {
    const io = this.io
    io.guide('https://login.tailscale.com/admin/settings/keys', policyCopy.keyInstructions + '\n\n' +
      ownerCopy.temporary, policyCopy.keyTitle)
    this.token = await io.ask(policyCopy.keyPrompt, { hidden: true })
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
    await ensurePolicy(this, owner, staging)
  }

  // Tailscale embeds the public key ID in a personal API key. Never infer
  // an ID from a label or from the most recent entry in the key list.
  async cleanupKey() {
    const id = /^tskey-api-([a-zA-Z0-9]+CNTRL)-[A-Za-z0-9_-]+$/.exec(this.token ?? '')?.[1]
    if (!id) return
    try {
      const key = await this.details(id, 'the temporary setup key')
      const now = Date.now(), created = Date.parse(key?.created), expires = Date.parse(key?.expires)
      if (key?.id !== id || key.keyType !== 'api' || key.invalid ||
        !(created <= now && created >= now - 3_600_000 && expires > now && expires - created <= 86_460_000)) return
      await this.io.working(ownerCopy.removeKey, () => this.api('revoke the temporary setup key', 'tailnet/-/keys/' + id, 'DELETE'))
      this.token = undefined
      this.io.success(ownerCopy.revoked)
    } catch (error) {
      this.io.warn(this.io.diagnostics.capture('Revoke temporary Tailscale key', error))
    }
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
    check(env.github.subject, 'Check the GitHub Actions OIDC subject before creating Tailscale trust.')
    const spec = { keyType: 'federated', issuer: 'https://token.actions.githubusercontent.com',
      subject: env.github.subject + ':environment:' + env.name, scopes: ['auth_keys'], tags: [tag] }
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

  async apply(journal: Journal, env: Environment, staging?: Environment, rotate = false, review = false) {
    if (rotate || review || this.needsKey(journal, env, staging)) {
      const owner = journal.vault.get('dashboards', 'owner')
      await this.authorize(owner, !!staging)
      const saved = journal.state.trust ??= {}
      const policy = journal.state.policy ??= {}
      for (const target of staging ? [env, staging] : [env]) {
        await this.io.stage('Checking GitHub Actions trust for ' + target.name + '...', () => this.federation(target))
        saved[target.name] = trustBinding(target)
        policy[target.name] = this.policyBinding(owner)
      }
      await this.retireMoved(journal)
    }
    await this.io.working('Checking Tailscale clients and saving credentials...', () =>
      issue(journal, this, Object.entries(slots).map(([slot, [title]]) => [slot, title, clientFields]), rotate))
    await env.setVariable('PLATFORM_TAILNET', this.suffix)
  }

  // After a move, remove the trust for the old repository. Delete only the
  // recorded credential, and only if it still belongs to that repository.
  private async retireMoved(journal: Journal) {
    const old = journal.state.moved?.trust
    if (!old) return
    // Save the new trust first, so an interruption cannot lose both.
    await journal.save()
    const rows = (await this.api('list existing trust credentials', 'tailnet/-/keys?all=true'))?.keys
    check(Array.isArray(rows), 'Tailscale returned an invalid credential list. Check trust credentials before retrying.')
    if (rows.some(row => row?.id === old.id && !row.invalid)) {
      const key = await this.details(old.id, 'the old GitHub trust')
      if (key?.id === old.id && key.keyType === 'federated' && key.subject === old.subject)
        await this.api('revoke the old GitHub trust', 'tailnet/-/keys/' + old.id, 'DELETE')
      else this.io.warn(`Tailscale credential ${old.id} no longer matches ${old.subject}. Setup left it alone. Review it at ${this.console}.`)
    }
    delete journal.state.moved.trust
    await journal.save()
  }

  async finalize(journal: Journal) {
    for (const [slot, [title]] of Object.entries(slots)) await retire(journal, this, slot, title)
  }
}
