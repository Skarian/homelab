import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { X509Certificate } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createSecureContext } from 'node:tls'
import { check, executable, IO, Stop, type Data, type Strings } from '../io.mts'
import { inTailnet } from '../lab.mts'
import { Environment } from '../github.mts'
import { password, stable, Vault } from '../vault.mts'
import { agreement, email, terms } from './access.mts'
import { cf } from './cloudflare.mts'
import { Tailnet } from './tailnet.mts'

export function validate(io: IO, host: string, chain: string, key: string): Strings {
  const cert = readFileSync(chain), privateKey = readFileSync(key)
  const reason = 'The staging certificate needs a matching key, valid chain and at least six hours remaining.'
  check(!cert.includes('PRIVATE KEY'), 'The staging chain must contain only certificates.')
  try { createSecureContext({ cert, key: privateKey }) } catch { throw new Stop(reason) }
  // Use Node for the leaf checks. Apple's bundled openssl may lack x509 -ext.
  const leaf = new X509Certificate(cert)
  check(leaf.subjectAltName === 'DNS:' + host && leaf.checkHost(host) === host, 'Use a single-name staging certificate.')
  check(leaf.validToDate.getTime() - Date.now() >= 6 * 3600_000, reason)
  io.run('openssl', ['verify', '-purpose', 'sslserver', '-untrusted', chain, chain], { reason })
  return { 'chain-base64': cert.toString('base64'), 'key-base64': privateKey.toString('base64') }
}

export async function certificate(lab: Vault, domain: string, accepted: string, lego = !!executable('lego')) {
  const io = lab.io
  const host = 'backup.staging.' + domain
  if (lego) {
    const choice = await io.ask(`Enter to obtain a Let’s Encrypt certificate for ${host} using Cloudflare DNS, or type import.`)
    check(['', 'import'].includes(choice), 'Choose automatic issuance or import.')
    if (!choice) {
      const contact = lab.get('dashboards', 'email')
      check(terms.test(accepted) && accepted === await agreement(io) && email.test(contact),
        'Review the current ACME agreement and dashboard contact before issuing a certificate.')
      const dir = mkdtempSync(join(tmpdir(), 'homelab-acme-'))
      try {
        const major = /\bv?([45])\.\d+\./.exec(io.run('lego', ['--version'], { cwd: dir }))?.[1]
        check(major, 'Use lego 4 or 5, or import the dedicated certificate.')
        const args = ['--accept-tos', '--email', contact, '--path', dir, '--dns', 'cloudflare', '-d', host]
        args.splice(major === '5' ? 0 : args.length, 0, 'run')
        io.run('lego', args, { cwd: dir, timeout: 600, env: { CF_DNS_API_TOKEN: lab.get('dashboards', 'dns-token') },
          reason: 'Certificate issuance failed. Check DNS, ACME limits and Cloudflare permissions.' })
        const base = join(dir, 'certificates', host)
        return validate(io, host, base + '.crt', base + '.key')
      } finally {
        rmSync(dir, { recursive: true, force: true })
      }
    }
  }
  io.log(`Use a trusted certificate dedicated to ${host}. Select the full chain (leaf first) and its unencrypted key outside Git.`)
  const chain = await io.file('Path to the staging full chain PEM')
  const key = await io.file('Path to the matching key', undefined, true)
  return validate(io, host, chain, key)
}

async function service(tenant: Tailnet, env: Environment, zone: string, domain: string) {
  const name = 'svc:backup-staging'
  let address = env.get('STAGING_VIP')
  if (!address || tenant.token) {
    await tenant.authorize(true)
    const path = 'tailnet/-/services'
    const services = (await tenant.api(path)).vipServices
    check(Array.isArray(services), 'Cannot verify the Tailscale service list. Check Services access before retrying.')
    if (!services.some((service: Data) => service.name === name)) {
      check(!address, 'Restore the missing Tailscale service and check its pinned address.')
      await tenant.api(path + '/' + name, 'PUT', { name, ports: ['tcp:443'] })
    }
    const entry = await tenant.api(path + '/' + name)
    check(entry.name === name && stable(entry.ports) === '["tcp:443"]', 'Conflicting Tailscale staging service.')
    const ipv4 = entry.addrs.filter(isIPv4)
    check(ipv4.length === 1 && (!address || address === ipv4[0]), 'Check the pinned Tailscale staging address.')
    address = ipv4[0]
  }
  check(inTailnet(address), 'Invalid staging service address.')
  const host = 'backup.staging.' + domain
  const records = () => cf(tenant.io, ['dns', 'records', 'list', '--zone', zone, '--name-exact', host])
  if (!records().length) cf(tenant.io, ['dns', 'records', 'create', '--zone', zone, '--body',
    JSON.stringify({ name: host, type: 'A', content: address, proxied: false, ttl: 60, comment: 'homelab-staging' })])
  const rows = records()
  check(rows.length === 1 && rows[0].name === host && rows[0].type === 'A' &&
    rows[0].content === address && rows[0].proxied === false, 'Conflicting staging DNS record.')
  env.setVariable('STAGING_VIP', address)
}

export async function staging(vault: Vault, lab: Vault, env: Environment, tenant: Tailnet,
  zone: string, domain: string, accepted: string, rotation?: Data) {
  await service(tenant, env, zone, domain)
  for (const [title, key, group] of [['backup', 'password', 'staging'], ['tls', 'key-base64', 'certificate']]) {
    const changing = rotation?.groups.includes(group) && vault.get(title, 'homelab-rotation') !== rotation!.id
    if (changing || !vault.get(title, key) || (title === 'tls' && !vault.get(title, 'chain-base64'))) {
      const values: Strings = title === 'backup' ? { password: password() } : await certificate(lab, domain, accepted)
      if (changing) {
        check(values[key] !== vault.get(title, key), 'Provide a new ' + title + ' credential for staging.')
        values['homelab-rotation'] = rotation!.id
      }
      vault.put(title, values)
    }
  }
}
