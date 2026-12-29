import { check, decode, Stop, type Data } from '../io.mts'
import { providerMessage } from '../diagnostics.mts'
import { stable } from '../vault.mts'
import { email } from './access.mts'
import { policyDocument } from './hujson.mts'
import { ownerCopy, policyCopy as copy } from './setup-copy.mts'
import type { Tailnet } from './tailnet.mts'

const host = 'tag:homelab', trial = 'tag:homelab-test', ci = 'tag:ci'
const issuer = 'tag:homelab-issuer', pdm = 'tag:homelab-pdm', pbs = 'tag:homelab-pbs', idp = 'tag:homelab-idp'
const stage = 'tag:backup-staging', service = 'svc:backup-staging'
const admin = 'autogroup:admin'

function object(parent: Data, key: string): Data {
  if (!Object.hasOwn(parent, key)) parent[key] = {}
  const value = parent[key]
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected a Tailscale policy object for ' + key + '.')
  return value
}

function array<T>(parent: Data, key: string): T[] {
  if (!Object.hasOwn(parent, key)) parent[key] = []
  check(Array.isArray(parent[key]), 'Expected a Tailscale policy list for ' + key + '.')
  return parent[key]
}

function matches(sources: string[], source: string) {
  return sources.includes(source) || (email.test(source) && sources.includes('autogroup:member'))
}

function includesPort(spec: string, port: number) {
  const tcp = spec.replace(/^tcp:/, '')
  if (tcp === '*') return true
  return tcp.split(',').some(span => {
    const [lo, hi = lo] = span.split('-').map(Number)
    return port >= lo && port <= hi
  })
}

// Check the explicit paths independently. A wildcard isn't a substitute for
// a lab rule when the owner later removes the tailnet's broad default.
export async function planPolicy(tenant: Tailnet, document: ReturnType<typeof policyDocument>, owner: string, staging: boolean) {
  check(email.test(owner), 'Check the Tailscale owner email in 1Password before granting access.')
  const { policy } = document
  for (const key of ['tagOwners', 'grants', 'acls', 'ssh', 'autoApprovers']) {
    check(!Object.keys(policy).some(k => k !== key && k.toLowerCase() === key.toLowerCase()),
      'Use the standard spelling for ' + key + ' in Tailscale before setup adds rules.')
  }
  const changes: string[] = []
  const added: Data = {}
  const tags = object(policy, 'tagOwners')
  function tag(name: string, required?: string) {
    const create = !Object.hasOwn(tags, name)
    const owners = array<string>(tags, name)
    const extra = create && (!required || name === required) ? [admin] : []
    if (required && !owners.includes(required)) extra.push(required)
    if (!extra.length) return
    owners.push(...extra)
    object(added, 'tagOwners')[name] = extra
    changes.push((create ? 'Create ' : 'Update ') + name + '   Add ' + extra.join(', ') + ' as owners')
  }
  tag(ci)
  tag(host, host)
  tag(trial, trial)
  tag(issuer)
  tag(pdm, issuer)
  tag(pbs, issuer)
  if (tenant.sso) tag(idp, issuer)
  if (staging) tag(stage)

  const { grants = [], ssh = [], acls = [] }: { grants?: Data[], ssh?: Data[], acls?: Data[] } = policy
  check([grants, ssh, acls].every(Array.isArray), 'Expected Tailscale grants, acls and ssh rules in lists.')
  // Introducing the very first explicit rule can change implicit access
  // between unrelated devices. Never silently cut over an existing tailnet.
  check('grants' in policy || 'acls' in policy,
    'The tailnet has no explicit network rules. Adding the first lab grant could disconnect other devices. Choose a baseline in Tailscale first.')
  const legacy = acls.filter(rule => rule.action === 'accept').map(rule => ({
    src: rule.src ?? rule.users ?? [], dst: rule.dst ?? rule.ports ?? [], proto: rule.proto,
  }))
  const broad = grants.some(rule => rule.src.includes('*') && rule.dst.includes('*') && rule.ip?.includes('*')) ||
    legacy.some(rule => rule.src.includes('*') && rule.dst.includes('*:*'))
  if (broad) tenant.io.warn(ownerCopy.defaultRule)

  const covered = (source: string, destination: string, port: number) =>
    grants.some(rule => matches(rule.src, source) && rule.dst.includes(destination) &&
      rule.ip?.some((spec: string) => includesPort(spec, port))) ||
    legacy.some(rule => matches(rule.src, source) && (!rule.proto || rule.proto === 'tcp' || rule.proto === '6') &&
      rule.dst.some((spec: string) => spec.startsWith(destination + ':') && includesPort(spec.slice(destination.length + 1), port)))

  function allow(label: string, src: string[], dst: string[], ports: number[], root = false) {
    const before = stable(added)
    // Keep each missing combination exact. Adding a full rule to fill one
    // missing port could bypass posture or routing constraints on another.
    for (const source of src) {
      const byPorts = new Map<string, string[]>()
      const login: string[] = []
      for (const destination of dst) {
        const missing = ports.filter(port => !covered(source, destination, port)).map(port => 'tcp:' + port)
        if (missing.length) {
          const key = missing.join(',')
          byPorts.set(key, [...(byPorts.get(key) ?? []), destination])
        }
        if (root && !ssh.some(rule => ['accept', 'check'].includes(rule.action) && matches(rule.src, source) &&
          rule.dst.includes(destination) && rule.users.includes('root'))) login.push(destination)
      }
      for (const [ip, dest] of byPorts) {
        const same = added.grants?.find((rule: Data) => rule.ip.join(',') === ip && stable(rule.dst) === stable(dest))
        if (same) same.src.push(source)
        else array<Data>(added, 'grants').push({ src: [source], dst: dest, ip: ip.split(',') })
      }
      if (login.length) array<Data>(added, 'ssh').push({ action: 'accept', src: [source], dst: login, users: ['root'] })
    }
    if (before !== stable(added)) changes.push(label)
  }
  allow(copy.ownerAccess(owner), [owner], [host], [22, 8006], true)
  allow(copy.ciAccess, [ci], [host, trial], [22, 8006], true)
  allow(copy.dashboards(owner), [owner, ci], [pdm, pbs], [443])
  allow(copy.management, [pdm], [host], [8006])
  allow(copy.backup, [host], [pbs], [443])
  if (tenant.sso) allow(copy.sso(owner), [owner, pdm, pbs], [idp], [443])
  if (staging) {
    check(![...grants, ...legacy].some(rule => rule.src.includes('*') || rule.src.includes(stage)),
      'Staging needs an isolated runner. Review wildcard and tag:backup-staging source rules before enabling staging.')
    const approvers = array<string>(object(object(policy, 'autoApprovers'), 'services'), service)
    check(approvers.every(t => t === stage), 'Another identity can advertise svc:backup-staging. Review its service auto-approvers.')
    if (!approvers.includes(stage)) {
      approvers.push(stage)
      added.autoApprovers = { services: { [service]: [stage] } }
      changes.push(copy.approveService)
    }
    const existing = [...grants, ...legacy].some(rule => rule.src.some((user: string) =>
      email.test(user) && covered(user, service, 443)))
    if (!existing) {
      const tester = await tenant.io.ask(copy.tester, { defaultValue: owner, placeholder: owner }) || owner
      check(email.test(tester), 'Use the Tailscale login email of an authorized staging tester.')
      allow(copy.staging(tester), [tester], [service], [443])
    }
  }
  for (const key of ['grants', 'ssh']) if (added[key]) array<Data>(policy, key).push(...added[key])
  return { changes, added }
}

const acl = 'tailnet/-/acl'
const settings = 'tailnet/-/settings'
const dns = 'tailnet/-/dns/preferences'
const hujson = 'application/hujson'

async function policyRequest(tenant: Tailnet, activity: string, data?: string, etag?: string) {
  const validating = data !== undefined && !etag
  const method = data === undefined ? 'GET' : 'POST'
  const path = '/api/v2/' + acl + (validating ? '/validate' : '')
  const trace = tenant.io.diagnostics
  const result = await tenant.io.request('api.tailscale.com', path, {
    policy: true, bearer: tenant.token, method, activity, data,
    headers: { Accept: validating ? 'application/json' : hujson, ...(data && { 'Content-Type': hujson }),
      ...(etag && { 'If-Match': etag }) },
    reason: 'Could not reach the Tailscale policy API.',
  })
  const { text, status, context, requestId } = result
  const success = status === 200
  if (success && (!validating || !text.trim())) return result
  // Validation returns HTTP 200 for a failed test as well. Never print the
  // raw response, which could contain the entire policy or private comments.
  let details: Data | undefined
  try { details = decode(text, 'Expected a Tailscale policy validation result.') } catch { /* fail with status below */ }
  if (success && details && stable(details) === '{}') return result
  const messages = [providerMessage(text, trace, true)]
  if (Array.isArray(details?.data)) {
    for (const [i, item] of details.data.entries()) for (const key of ['errors', 'warnings'])
      if (Array.isArray(item?.[key])) for (const detail of item[key])
        if (typeof detail === 'string') messages.push(`Test ${i + 1} ${key}  ${detail}`)
  }
  const label = 'Tailscale ' + method + ' ' + path
  const reason = status === 412 ? copy.conflict : validating ? 'Tailscale policy validation failed.' : 'Tailscale policy request failed.'
  const detail = trace.failure(label, [...messages, context].filter(Boolean).join('\n') || 'Unexpected policy response.', { status, requestId })
  throw new Stop(`${reason} (HTTP ${status})\n${label}\n${detail}`, 'provider')
}

export async function ensurePolicy(tenant: Tailnet, owner: string, staging: boolean) {
  const io = tenant.io
  const current = await policyRequest(tenant, 'Checking Tailscale policy...')
  const document = policyDocument(current.text)
  const { changes, added } = await planPolicy(tenant, document, owner, staging)
  const changePolicy = changes.length > 0
  const features = await tenant.api('read tailnet settings', settings)
  check(features && typeof features === 'object', 'Tailscale did not return tailnet settings.')
  if (changePolicy && features.aclsExternallyManagedOn) {
    io.note(JSON.stringify(added, null, 2), 'Missing Tailscale entries for your external policy')
    throw new Stop(copy.external)
  }
  // Only the ts.net identity provider needs these tailnet-wide settings.
  // Dashboard proxies forward TCP with their own custom-domain certificates.
  const prefs = tenant.sso && await tenant.api('check MagicDNS', dns)
  if (tenant.sso) {
    check(typeof prefs?.magicDNS === 'boolean' && typeof features.httpsEnabled === 'boolean',
      'Tailscale did not return the current MagicDNS and HTTPS settings. Check admin access.')
    if (!prefs.magicDNS) changes.push(ownerCopy.dns)
    if (!features.httpsEnabled) changes.push(ownerCopy.https)
  }
  if (!changes.length) { io.success(copy.ready); return }
  const candidate = changePolicy ? document.render() : undefined
  if (candidate) {
    check(/^"[^"\s,]+"$/.test(current.etag ?? ''), copy.missingVersion)
    await policyRequest(tenant, copy.validate, candidate)
  }
  io.note([copy.intro, '', ...changes.map(line => '• ' + line)].join('\n'), copy.title(tenant.suffix))
  await io.confirm(copy.confirm, { active: copy.accept, inactive: copy.decline })
  if (candidate) {
    await policyRequest(tenant, copy.save, candidate, current.etag)
    const saved = await policyRequest(tenant, copy.verify)
    check(stable(policyDocument(saved.text).policy) === stable(document.policy),
      'The saved Tailscale policy differs from the approved changes. Run setup again to review the current policy.')
  }
  if (tenant.sso && !prefs.magicDNS) {
    await tenant.api('enable MagicDNS', dns, 'POST', { magicDNS: true })
    check((await tenant.api('verify MagicDNS', dns))?.magicDNS === true, 'Tailscale did not enable MagicDNS.')
  }
  if (tenant.sso && !features.httpsEnabled) {
    await tenant.api('enable HTTPS certificates', settings, 'PATCH', { httpsEnabled: true })
    check((await tenant.api('verify HTTPS certificates', settings))?.httpsEnabled === true, 'Tailscale did not enable HTTPS certificates.')
  }
  io.success(copy.applied)
}
