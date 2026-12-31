import { ownerCopy } from './setup-copy.mts'
import { preflightCopy } from './preflight-copy.mts'
import { opAccessError } from '../sessions.mts'
import { check, IO, Stop, transient, type Data, type Strings } from '../io.mts'
import { Environment, GitHub } from '../github.mts'
import { Journal, op, opId, password, Vault } from '../vault.mts'
import { staleToken } from './move.mts'
import type { Tailnet } from './tailnet.mts'
import { randomInt } from 'node:crypto'

export const email = /^[a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/
// Tailscale identifies GitHub and passkey sign-ins this way.
export const isLogin = (value: string) => email.test(value) || /^[\w.-]+@(?:github|passkey)$/.test(value)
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

const recoveryTitle = 'Homelab LAN recovery key'

// 1Password generates and keeps the private key. Setup only reads the public half.
export async function recoveryKey(io: IO, vault: string, create = false) {
  const find = async () => (await op(io, ['item', 'list', '--vault', vault, '--include-archive']))
    .filter((row: Data) => row.title === recoveryTitle)
  let rows = await find()
  if (!rows.length) {
    if (!create) return ''
    await op(io, ['item', 'create', '--category=ssh', '--title', recoveryTitle, '--vault', vault, '--ssh-generate-key=ed25519'])
    rows = await find()
  }
  check(rows.length === 1 && (rows[0].state ?? 'ACTIVE') === 'ACTIVE' && opId.test(rows[0].id),
    `Keep exactly one active “${recoveryTitle}” in the recovery vault, then retry.`)
  const reason = 'Could not read the LAN recovery public key from 1Password.'
  const key = await io.run('op', ['read', `op://${vault}/${rows[0].id}/public key`], { reason, failure(stderr, code) {
    const access = opAccessError(stderr, code)
    return access ? new Stop(reason + ' ' + access.message, access.code, access.exit, access.guidance) : new Stop(reason, 'provider')
  } })
  await verifyKey(io, key)
  return key
}

export async function checkRecovery(io: IO, vault: string, saved: string) {
  const key = await recoveryKey(io, vault)
  check(key && key.split(' ').slice(0, 2).join(' ') === saved.split(' ').slice(0, 2).join(' '),
    'The LAN recovery key in your recovery vault is missing or differs from the one setup saved. ' +
    'Restore it from 1Password history, or delete recovery/public-key from the lab vault and run homelab init for a new one.')
  io.success('Your recovery vault holds the LAN recovery key')
}

export async function agreement(io: IO) {
  const reply = await io.request('acme-v02.api.letsencrypt.org', '/directory', { reason: 'Could not read the current Let’s Encrypt agreement.' })
  const url = reply.meta.termsOfService
  check(terms.test(url), 'Unexpected Let’s Encrypt agreement URL.')
  return url
}

// Collect the owner's decisions before creating a vault, pinning the domain
// or changing GitHub. Write only after those destinations have been verified.
export async function collectOwner(vault: Vault, recovery: Vault, live: boolean, tenant: Tailnet, env: Environment) {
  const io = vault.io
  const saved = vault.get('dashboards', 'owner')
  const defaultOwner = saved || (isLogin(tenant.login) ? tenant.login : '')
  const bothNew = !vault.get('dashboards', 'email') && !vault.get('monitoring', 'email')
  let useDefault = false
  if (email.test(defaultOwner) && bothNew) {
    io.step(preflightCopy.contactsNote)
    useDefault = await io.choose(ownerCopy.contacts(defaultOwner), [
      { value: 'same', label: ownerCopy.sameEmail }, { value: 'edit', label: ownerCopy.editEmails },
    ]) === 'same'
  }
  const login = saved || (useDefault ? defaultOwner : await io.ask('Tailscale owner login', {
    placeholder: defaultOwner || 'you@example.com', defaultValue: defaultOwner || undefined,
  }))
  check(isLogin(login), 'Enter the Tailscale owner login, such as you@example.com or you@github.')
  async function address(title: string, label: string) {
    const existing = vault.get(title, 'email')
    if (existing) return existing
    if (useDefault) return login
    const suggested = email.test(login) ? login : undefined
    const contact = (await io.ask(`Email for ${label}`, { placeholder: suggested ?? 'you@example.com', defaultValue: suggested })) || suggested || ''
    check(email.test(contact), 'Enter a valid email address.')
    return contact
  }
  const contact = await address('dashboards', 'certificate renewal notices')
  const alerts = await address('monitoring', 'monitoring alerts')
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
    // Hosts of a live lab trust the saved key. Before that, replace a key
    // from an earlier setup that kept it on one computer.
    if (!live || !vault.get('recovery', 'public-key'))
      await vault.put('recovery', { 'public-key': await recoveryKey(io, recovery.id!, true) })
    if (url) await env.setVariable('ACME_TERMS', url)
  }
}

// Save the pasted token as soon as GitHub accepts it. A failed check of the
// test run must not cost the owner a token GitHub shows only once.
const untested = (vault: Vault) => vault.get('github', 'homelab-test') === 'pending'
async function enrollmentToken(vault: Vault, github: GitHub, extra: Strings, replaced?: string) {
  let token = !replaced && untested(vault) ? vault.get('github', 'actions-token') : ''
  let run: number | undefined
  if (token) {
    vault.io.step('Testing the GitHub token saved by the last attempt.')
    try { run = await github.testToken(token) }
    catch (error) {
      if (transient(error)) throw error
      vault.io.warn(vault.io.diagnostics.capture('Test the saved GitHub token', error))
      token = ''
    }
  }
  if (!token) {
    token = await github.askToken()
    check(!replaced || token !== replaced, 'Provide a fresh github credential.')
    let lost: unknown
    try { run = await github.testToken(token) }
    catch (error) {
      if (!transient(error)) throw error
      lost = error
    }
    await vault.put('github', { 'actions-token': token, 'homelab-test': 'pending', ...extra })
    if (lost) throw lost
  }
  await github.wait(run!, 'deploy')
  await vault.put('github', { 'homelab-test': 'passed' })
}

export async function generate(journal: Journal, github: GitHub, rotation?: Data) {
  const vault = journal.vault
  for (const [title, key, factory, group] of [
    ['deploy-token', 'password', password, 'access'], ['monitoring', 'password', password, 'access'],
    ['installer', 'otp', installer, 'access'], ['github', 'actions-token', undefined, 'github'],
  ] as const) {
    const changing = rotation?.groups.includes(group)
    if (changing && vault.get(title, 'homelab-rotation') === rotation!.id) {
      check(vault.get(title, key), 'Restore the rotated ' + title + ' credential from 1Password history.')
      if (title === 'github' && untested(vault)) await enrollmentToken(vault, github, {})
      continue
    }
    const saved = vault.get(title, key), extra: Strings = changing ? { 'homelab-rotation': rotation!.id } : {}
    if (!factory) {
      const replace = changing || staleToken(journal)
      if (replace || !saved || untested(vault)) await enrollmentToken(vault, github, extra, replace ? saved : undefined)
    } else if (changing || !saved) {
      const value = factory()
      check(!changing || value !== saved, 'Provide a fresh ' + title + ' credential.')
      await vault.put(title, { [key]: value, ...extra })
    }
  }
}
