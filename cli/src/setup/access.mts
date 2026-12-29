import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { check, IO, localFile, type Data } from '../io.mts'
import { Environment, GitHub } from '../github.mts'
import { Journal, password, Vault } from '../vault.mts'
import { Tailnet } from './tailnet.mts'
import { randomInt } from 'node:crypto'

export const email = /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/
export const terms = /^https:\/\/letsencrypt\.org\/documents\/[A-Za-z0-9._-]+\.pdf$/
export const otp = /^(?:otpauth:\/\/totp\/[^?]*\?secret=)?[A-Za-z2-7]{32}$/
const installer = () => 'otpauth://totp/Homelab?secret=' +
  Array.from({ length: 32 }, () => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[randomInt(32)]).join('')

export async function verifyKey(io: IO, key: string) {
  check(/^(?:ssh-(?:rsa|ed25519)|ecdsa-sha2-nistp(?:256|384|521)|sk-\S+@openssh.com) [A-Za-z0-9+/]+=*(?: [^\r\n]*)?$/.test(key),
    'Use a single OpenSSH public key.')
  const fingerprint = await io.run('ssh-keygen', ['-lf', '-'], { data: key + '\n', reason: 'Invalid LAN recovery public key.' })
  check(/^\d+ SHA256:[A-Za-z0-9+/]+ /.test(fingerprint), 'Could not read the public key fingerprint.')
  io.log('LAN recovery fingerprint ' + fingerprint.split(' ')[1])
}

async function publicKey(io: IO) {
  const ssh = join(io.home, '.ssh')
  const choices = existsSync(ssh) ? readdirSync(ssh).filter(p => p.endsWith('.pub')).sort() : []
  let path = ''
  if (choices.length) {
    const selected = await io.choose(
      'Choose a public SSH key for emergency LAN root access (keep the private key on your computer)',
      [
        ...choices.map(name => ({ value: join(ssh, name), label: name, hint: '~/.ssh/' + name })),
        { value: '__other__', label: 'Enter another .pub file path' },
      ],
    )
    path = selected === '__other__' ? await io.file('Path to the recovery public key (.pub)', /.+\.pub$/) : selected
  } else {
    io.step('Choose a public SSH key for emergency LAN root access (keep the private key on your computer).')
    path = await io.file('Path to the recovery public key (.pub)', /.+\.pub$/)
  }
  const key = readFileSync(localFile(path, 16384), 'utf8').trim()
  await verifyKey(io, key)
  return key
}

export async function agreement(io: IO) {
  const reply = await io.request('acme-v02.api.letsencrypt.org', '/directory', { reason: 'Could not read the current Let’s Encrypt agreement.' })
  const url = reply.meta.termsOfService
  check(terms.test(url), 'Unexpected Let’s Encrypt agreement URL.')
  return url
}

// Collect the owner's decisions before creating a vault, pinning the domain
// or changing GitHub. Write only after those destinations have been verified.
export async function collectOwner(vault: Vault, tenant: Tailnet, env: Environment) {
  const io = vault.io
  let login = vault.get('dashboards', 'owner')
  if (!login) {
    login = email.test(tenant.login)
      ? tenant.login
      : await io.ask('Tailscale owner email', { placeholder: 'you@example.com' })
    check(email.test(login), 'Enter a valid email address for the Tailscale owner.')
    await io.confirm(`Use ${login} for management admin and backup access when SSO is enabled?`, {
      active: 'Yes, use this email', inactive: 'No, cancel',
    })
  }
  check(email.test(login), 'Check the dashboard owner email in 1Password.')
  async function address(title: string, label: string) {
    const saved = vault.get(title, 'email')
    if (saved) return saved
    const contact = (await io.ask(`Email for ${label}`, { placeholder: login, defaultValue: login })) || login
    check(email.test(contact), 'Enter a valid email address.')
    return contact
  }
  const contact = await address('dashboards', 'certificate renewal notices')
  const alerts = await address('monitoring', 'monitoring alerts')
  const key = vault.get('recovery', 'public-key') || await publicKey(io)
  const url = env.get('ACME_TERMS') ? undefined : await agreement(io)
  if (url) {
    io.note(url, 'Let’s Encrypt subscriber agreement')
    await io.confirm('Accept the Let’s Encrypt agreement for your lab dashboards?', {
      active: 'Yes, accept', inactive: 'No, cancel',
    })
  }
  return async () => {
    await vault.put('dashboards', { owner: login, email: contact })
    await vault.put('monitoring', { email: alerts, password: vault.get('monitoring', 'password') || password() })
    await vault.put('recovery', { 'public-key': key })
    if (url) await env.setVariable('ACME_TERMS', url)
  }
}

export async function generate(journal: Journal, github: GitHub, rotation?: Data) {
  const vault = journal.vault
  for (const [title, key, factory, group] of [
    ['deploy-token', 'password', password, 'access'], ['monitoring', 'password', password, 'access'],
    ['installer', 'otp', installer, 'access'], ['github', 'actions-token', () => github.dispatchToken(), 'github'],
  ] as const) {
    const changing = rotation?.groups.includes(group)
    if (changing && vault.get(title, 'homelab-rotation') === rotation!.id) {
      check(vault.get(title, key), 'Restore the rotated ' + title + ' credential from 1Password history.')
      continue
    }
    if (changing || !vault.get(title, key)) {
      const value = await factory()
      check(!changing || value !== vault.get(title, key), 'Provide a fresh ' + title + ' credential.')
      await vault.put(title, { [key]: value, ...(changing && { 'homelab-rotation': rotation!.id }) })
    }
  }
}
