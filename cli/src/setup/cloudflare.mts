import { check, decode, domainPattern, IO, sha256, Stop, type Data, type Strings } from '../io.mts'
import { operation, providerMessage } from '../diagnostics.mts'
import { CloudflareLogin } from '../sessions.mts'
import { Environment } from '../github.mts'
import { Journal, stable } from '../vault.mts'
import { issue, retire, type Issuer } from './issuance.mts'
import { standaloneCopy as copy } from './standalone-copy.mts'

export const identifier = /^[0-9a-f]{32}$/
export const slots: Record<string, [string, string[]]> = {
  deploy: ['cloudflare', ['api-token']],
  tunnels: ['cloudflare', ['tunnels-token']],
  dns: ['dashboards', ['dns-token']],
  state: ['terraform', ['access-key-id', 'secret-access-key']],
}

export async function cf(io: IO, args: string[], account?: string) {
  const reason = 'Cloudflare refused ' + args.slice(0, 2).join(' ') + '. Check cf auth whoami, API Token Provisioning, R2 and permissions.'
  const result = decode(await io.run('cf', args, {
    reason, env: account ? { CLOUDFLARE_ACCOUNT_ID: account } : {},
    failure(stderr) {
      if (args.join(' ') === 'accounts tokens permission-groups list' && /\b403 Forbidden\b/i.test(stderr))
        return new CloudflareLogin('Cloudflare refused API Token Provisioning. Check the consent checkbox and account permissions.', 'provider', 1, {
          resolution: 'Run cf auth login --force and enable API Token Provisioning on the consent screen.',
          effect: 'Opens your browser and replaces the local Cloudflare session. Nothing in your lab was changed.',
          retry: 'homelab init --dry-run',
        })
    },
  }), reason)
  io.diagnostics.protectFields(result)
  if (result?.success === false) {
    const detail = io.diagnostics.failure(operation('cf', args),
      providerMessage(JSON.stringify(result), io.diagnostics, true) || 'Cloudflare returned success=false without a reason.')
    throw new Stop(reason + '\n' + detail, 'provider')
  }
  if (result && Object.hasOwn(result, 'result')) {
    const paging = args.includes('--page') && (args[0] === 'zones' && args[1] === 'list' ||
      args.slice(0, 3).join(' ') === 'accounts tokens list')
    if (paging && result.result_info) {
      const page = Number(args[args.indexOf('--page') + 1])
      const size = Number(args[args.indexOf('--per-page') + 1])
      const info = result.result_info
      const count = result.result?.length
      check((info.page ?? page) === page && (info.per_page ?? size) === size && (info.count ?? count) === count &&
        ((info.total_pages ?? 0) <= page || count === size) &&
        (info.total_count == null || count === Math.min(size, Math.max(0, info.total_count - (page - 1) * size))),
        'Incomplete Cloudflare page. Check the selected account.')
    }
    check(paging || (result.result_info?.total_pages ?? 1) <= 1,
      'Incomplete Cloudflare result. Check the selected account.')
    return result.result
  }
  return result
}

export async function chooseDomain(io: IO, requested?: string) {
  const zones = new Map<string, string>()
  for (let page = 1; ; page++) {
    const rows = await cf(io, ['zones', 'list', '--status', 'active', '--order', 'name', '--per-page', '50', '--page', String(page)])
    check(Array.isArray(rows) && rows.length <= 50, 'Unexpected Cloudflare zone list.')
    for (const row of rows) {
      if (row.status !== 'active') continue
      check(domainPattern.test(row.name) && !zones.has(row.name) && identifier.test(row.id),
        'Ambiguous or invalid Cloudflare zones. Check your active cf profile.')
      zones.set(row.name, row.id)
    }
    if (rows.length < 50) break
  }
  const choices = [...zones.keys()].sort()
  check(choices.length, 'No active Cloudflare domains found. Add a domain or sign in to the right Cloudflare account.')
  let domain = requested ?? choices[0]
  if (!requested && choices.length > 1) {
    domain = await io.choose(
      copy.domainPrompt,
      choices.map(name => ({ value: name, label: name })),
    )
  }
  check(zones.has(domain), 'Select an active Cloudflare domain from your account. Nothing was changed.')
  return { domain, zone: zones.get(domain) }
}

export class Cloudflare implements Issuer {
  io: IO
  account: string
  zone: string
  console: string
  missing: string[] = []
  groups: Data[] = []

  private constructor(io: IO, account: string, zone: string) {
    this.io = io
    this.account = account
    this.zone = zone
    this.console = `https://dash.cloudflare.com/${this.account}/api-tokens`
  }

  static async inspect(domain: string, env: Environment) {
    const io = env.github.io
    const zones = await cf(io, ['zones', 'list', '--name', domain])
    check(zones.length === 1 && zones[0].name === domain && zones[0].status === 'active',
      'Sign in to a Cloudflare profile with one active zone for ' + domain + '.')
    const cloud = new Cloudflare(io, zones[0].account.id, zones[0].id)
    for (const [key, id] of [['CLOUDFLARE_ACCOUNT_ID', cloud.account], ['CLOUDFLARE_ZONE_ID', cloud.zone]])
      check(identifier.test(id) && (!env.get(key) || env.get(key) === id),
        'Cloudflare account does not match ' + key + '. Switch back to the original account.')
    cloud.groups = await cf(cloud.io, ['accounts', 'tokens', 'permission-groups', 'list'], cloud.account)
    for (const bucket of ['homelab-recovery', 'homelab-state']) {
      const result = await cf(cloud.io, ['r2', 'buckets', 'list', '--name-contains', bucket], cloud.account)
      const rows = result.buckets ?? result
      check(Array.isArray(rows), 'Unexpected R2 bucket list.')
      if (!rows.some(row => row.name === bucket)) cloud.missing.push(bucket)
    }
    return cloud
  }

  async published() {
    const rows = await cf(this.io, ['workers', 'scripts', 'search', '--name', 'homelab-enroll'], this.account)
    check(Array.isArray(rows) && rows.every(row => row.script_name), 'Could not check whether the enrollment Worker is published.')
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
      check(ids.size === 1, 'Your Cloudflare profile needs the ' + name + ' permission.')
      return { id: [...ids][0] }
    }
    return rules[slot].map(([resource, names]) => ({
      effect: 'allow', resources: { [resource]: '*' }, permission_groups: names.map(group),
    }))
  }

  async lookup(name: string) {
    // The account tokens endpoint caps pages at 50. A later page can hold an
    // interrupted issuance or a second match, so always finish the scan.
    const seen = new Set<string>()
    let match: string | undefined
    for (let page = 1; ; page++) {
      const rows = await cf(this.io, ['accounts', 'tokens', 'list', '--per-page', '50', '--page', String(page)], this.account)
      check(Array.isArray(rows) && rows.length <= 50, 'Unexpected Cloudflare token list.')
      for (const row of rows) {
        check(identifier.test(row?.id) && !seen.has(row.id) && typeof row.name === 'string',
          'Invalid or repeated Cloudflare token page. Check the selected account.')
        seen.add(row.id)
        if (row.name !== name) continue
        check(!match, 'Duplicate Cloudflare token names. Check the selected account.')
        match = row.id
      }
      if (rows.length < 50) return match
    }
  }

  async issue(slot: string, name: string) {
    const rules = this.policies(slot)
    const result = await cf(this.io, ['accounts', 'tokens', 'create', '--name', name, '--policies', JSON.stringify(rules)], this.account)
    const id = result?.id
    check(typeof id === 'string' && identifier.test(id) && result.name === name && result.status === 'active' &&
      typeof result.value === 'string' && result.value.length > 20,
      'Cloudflare did not return an active ' + slot + ' token with its secret. Rerun setup to check the reserved token.')
    const details = await cf(this.io, ['accounts', 'tokens', 'get', id], this.account)
    const normalized = (policies: Data[]) => stable(policies.map(p =>
      stable([p.effect, p.resources, p.permission_groups.map((g: Data) => g.id).sort()])).sort())
    check(details?.name === name && Array.isArray(details.policies) &&
      details.policies.every((p: Data) => Array.isArray(p?.permission_groups) &&
        p.permission_groups.every((g: Data) => typeof g?.id === 'string')) &&
      normalized(details.policies) === normalized(rules), 'Cloudflare returned an unexpected token scope for ' + slot + '.')
    const values: Strings = slot === 'state' ? { 'access-key-id': id, 'secret-access-key': sha256(result.value) } :
      { [slots[slot][1][0]]: result.value }
    return { id, values }
  }

  async retire(id: string) {
    check(identifier.test(id), 'Unexpected Cloudflare token ID.')
    await cf(this.io, ['accounts', 'tokens', 'delete', id, '--force'], this.account)
  }

  async apply(journal: Journal, env: Environment, rotate = false) {
    for (const bucket of this.missing) {
      const result = await cf(this.io, ['r2', 'buckets', 'create', '--name', bucket], this.account)
      check(result.name === bucket, 'Cloudflare did not confirm creating R2 bucket ' + bucket + '.')
    }
    await issue(journal, this, Object.entries(slots).map(([slot, [title, keys]]) => [slot, title, keys]), rotate)
    await env.setVariable('CLOUDFLARE_ACCOUNT_ID', this.account)
    await env.setVariable('CLOUDFLARE_ZONE_ID', this.zone)
  }

  async finalize(journal: Journal) {
    for (const [slot, [title]] of Object.entries(slots)) await retire(journal, this, slot, title)
  }
}
