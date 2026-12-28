import { check, decode, domainPattern, IO, sha256, Stop, type Data, type Strings } from '../io.mts'
import { Environment } from '../github.mts'
import { Journal, stable } from '../vault.mts'
import { issue, retire, type Issuer } from './issuance.mts'

export const identifier = /^[0-9a-f]{32}$/
export const slots: Record<string, [string, string[]]> = {
  deploy: ['cloudflare', ['api-token']],
  tunnels: ['cloudflare', ['tunnels-token']],
  dns: ['dashboards', ['dns-token']],
  state: ['terraform', ['access-key-id', 'secret-access-key']],
}

export function cf(io: IO, args: string[], account?: string) {
  const reason = 'Cloudflare refused ' + args.slice(0, 2).join(' ') + '. Check cf auth whoami, API Token Provisioning, R2 and permissions.'
  const result = decode(io.run('cf', args, {
    reason, env: account ? { CLOUDFLARE_ACCOUNT_ID: account } : {},
    failure(stderr) {
      if (args.join(' ') === 'accounts tokens permission-groups list' && /\b403 Forbidden\b/i.test(stderr))
        return new Stop('Cloudflare sign-in succeeded, but access to account token permissions was denied.', 'provider', 1, {
          resolution: 'Check API Token Provisioning for the selected account. If the permission was left unchecked, ask before running cf auth login --force and select that permission on the consent screen.',
          effect: 'Signing in again opens a browser and replaces the local Cloudflare session. No lab changes made.',
          retry: 'homelab init --dry-run',
        })
    },
  }), reason)
  if (result && Object.hasOwn(result, 'result')) {
    const paging = args[0] === 'zones' && args[1] === 'list' && args.includes('--page')
    check(result.success !== false && (paging || (result.result_info?.total_pages ?? 1) <= 1),
      'Incomplete Cloudflare result. Check the selected account.')
    return result.result
  }
  return result
}

export async function chooseDomain(io: IO, requested?: string) {
  const zones = new Map<string, string>()
  for (let page = 1; ; page++) {
    const rows = cf(io, ['zones', 'list', '--status', 'active', '--order', 'name', '--per-page', '50', '--page', String(page)])
    check(Array.isArray(rows) && rows.length <= 50, 'Unexpected Cloudflare zone list.')
    for (const row of rows) {
      if (row.status !== 'active') continue
      check(domainPattern.test(row.name) && !zones.has(row.name) && identifier.test(row.id),
        'Ambiguous or invalid Cloudflare zones. Check the selected cf profile.')
      zones.set(row.name, row.id)
    }
    if (rows.length < 50) break
  }
  const choices = [...zones.keys()].sort()
  check(choices.length, 'No active Cloudflare domains. Add a zone or select another cf profile.')
  let domain = requested ?? choices[0]
  if (!requested && choices.length > 1) {
    io.log(choices.map((name, i) => (i + 1) + '. ' + name).join('\n'))
    const selection = (await io.ask('Choose a Cloudflare domain by number or name, or use --domain.')).toLowerCase()
    domain = /^\d+$/.test(selection) ? choices[Number(selection) - 1] : selection
  }
  check(zones.has(domain), 'Select an active Cloudflare domain from your profile. No changes made.')
  return { domain, zone: zones.get(domain) }
}

export class Cloudflare implements Issuer {
  io: IO
  account: string
  zone: string
  console: string
  missing: string[] = []
  groups: Data[]

  constructor(domain: string, env: Environment) {
    this.io = env.github.io
    const zones = cf(this.io, ['zones', 'list', '--name', domain])
    check(zones.length === 1 && zones[0].name === domain && zones[0].status === 'active',
      'Choose a cf profile with exactly one active zone for the configured domain.')
    this.zone = zones[0].id
    this.account = zones[0].account.id
    this.console = `https://dash.cloudflare.com/${this.account}/api-tokens`
    for (const [key, id] of [['CLOUDFLARE_ACCOUNT_ID', this.account], ['CLOUDFLARE_ZONE_ID', this.zone]])
      check(identifier.test(id) && (!env.get(key) || env.get(key) === id),
        'Cloudflare disagrees with ' + key + '. Select the original account.')
    this.groups = cf(this.io, ['accounts', 'tokens', 'permission-groups', 'list'], this.account)
    for (const bucket of ['homelab-recovery', 'homelab-state']) {
      const result = cf(this.io, ['r2', 'buckets', 'list', '--name-contains', bucket], this.account)
      const rows = result.buckets ?? result
      check(Array.isArray(rows), 'Unexpected R2 bucket list.')
      if (!rows.some(row => row.name === bucket)) this.missing.push(bucket)
    }
  }

  published() {
    const rows = cf(this.io, ['workers', 'scripts', 'search', '--name', 'homelab-enroll'], this.account)
    check(Array.isArray(rows) && rows.every(row => row.script_name), 'Cannot verify whether enrollment is already published.')
    return rows.some(row => row.script_name === 'homelab-enroll')
  }

  policies(slot: string) {
    const account = 'com.cloudflare.api.account.' + this.account
    const zone = 'com.cloudflare.api.account.zone.' + this.zone
    const bucket = 'com.cloudflare.edge.r2.bucket.' + this.account + '_default_homelab-state'
    const rules: Record<string, [string, string[]][]> = {
      deploy: [[account, ['Workers Scripts Write', 'Workers R2 Storage Write']],
        [zone, ['Workers Routes Write', 'DNS Write', 'Zone Read']]],
      tunnels: [[account, ['Cloudflare Tunnel Write']], [zone, ['DNS Write']]],
      dns: [[zone, ['DNS Write', 'Zone Read']]],
      state: [[bucket, ['Workers R2 Storage Bucket Item Write']]],
    }
    const group = (name: string) => {
      const ids = new Set(this.groups.filter(g => g.name === name || g.name === name.replace(/ Write$/, ' Edit')).map(g => g.id))
      check(ids.size === 1, 'The current Cloudflare profile needs the ' + name + ' permission.')
      return { id: [...ids][0] }
    }
    return rules[slot].map(([resource, names]) => ({
      effect: 'allow', resources: { [resource]: '*' }, permission_groups: names.map(group),
    }))
  }

  async lookup(name: string) {
    const rows = cf(this.io, ['accounts', 'tokens', 'list', '--per-page', '100'], this.account)
    check(Array.isArray(rows) && rows.length < 100, 'Cloudflare token list may be incomplete.')
    const matches = rows.filter(t => t.name === name)
    check(matches.length <= 1 && (!matches.length || identifier.test(matches[0].id)), 'Invalid or duplicate Cloudflare token names.')
    return matches[0]?.id
  }

  async issue(slot: string, name: string) {
    const rules = this.policies(slot)
    const result = cf(this.io, ['accounts', 'tokens', 'create', '--name', name, '--policies', JSON.stringify(rules)], this.account)
    const id = result.id
    check(identifier.test(id) && result.name === name && result.status === 'active' && result.value.length > 20,
      'Cloudflare did not return an active credential.')
    const details = cf(this.io, ['accounts', 'tokens', 'get', id], this.account)
    const normalized = (policies: Data[]) => stable(policies.map(p =>
      stable([p.effect, p.resources, p.permission_groups.map((g: Data) => g.id).sort()])).sort())
    check(details.name === name && normalized(details.policies) === normalized(rules), 'Unexpected Cloudflare credential scope.')
    const values: Strings = slot === 'state' ? { 'access-key-id': id, 'secret-access-key': sha256(result.value) } :
      { [slots[slot][1][0]]: result.value }
    return { id, values }
  }

  async retire(id: string) {
    check(identifier.test(id), 'Unexpected Cloudflare token ID.')
    cf(this.io, ['accounts', 'tokens', 'delete', id, '--force'], this.account)
  }

  async apply(journal: Journal, env: Environment, rotate = false) {
    for (const bucket of this.missing) {
      const result = cf(this.io, ['r2', 'buckets', 'create', '--name', bucket], this.account)
      check(result.name === bucket, 'R2 bucket creation unconfirmed.')
    }
    await issue(journal, this, Object.entries(slots).map(([slot, [title, keys]]) => [slot, title, keys]), rotate)
    env.setVariable('CLOUDFLARE_ACCOUNT_ID', this.account)
    env.setVariable('CLOUDFLARE_ZONE_ID', this.zone)
  }

  async finalize(journal: Journal) {
    for (const [slot, [title]] of Object.entries(slots)) await retire(journal, this, slot, title)
  }
}
