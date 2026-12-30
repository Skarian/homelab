import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { ownerCopy } from './setup-copy.mts'
import { preflightCopy } from './preflight-copy.mts'
import { join } from 'node:path'
import { check, IO, localFile, outsideCheckout, transient, type Data, type Strings } from '../io.mts'
import { Environment, GitHub } from '../github.mts'
import { Journal, password, Vault } from '../vault.mts'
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

function publicFiles(io: IO) {
  const ssh = join(io.home, '.ssh')
  if (!existsSync(ssh)) return []
  return readdirSync(ssh, { withFileTypes: true }).flatMap(entry => {
    if (entry.isFile() && entry.name.endsWith('.pub')) return [entry.name]
    if (entry.isDirectory() && /^homelab-recovery-[\w-]+$/.test(entry.name) &&
      existsSync(join(ssh, entry.name, 'id_ed25519.pub'))) return [join(entry.name, 'id_ed25519.pub')]
    return []
  }).sort()
}

export async function checkPrivateKey(io: IO, path: string, publicKey: string) {
  const privatePath = localFile(path)
  outsideCheckout(privatePath)
  const derived = await io.openSSH(['-y', '-f', privatePath])
  check(derived.split(/\s+/).slice(0, 2).join(' ') === publicKey.split(/\s+/).slice(0, 2).join(' '),
    'This private key does not match the LAN recovery key saved in 1Password. Choose its original private key.')
}

export async function verifyLocalRecovery(io: IO, saved: string) {
  io.note(preflightCopy.recoveryKey, 'Check LAN recovery')
  const candidates = publicFiles(io).map(name => join(io.home, '.ssh', name.slice(0, -4)))
    .filter(path => existsSync(path) && lstatSync(path).isFile())
  const selected = candidates.length ? await io.choose('Recovery key', [
    ...candidates.map(path => ({ value: path, label: path })),
    { value: '__other__', label: 'Enter a different path' },
  ]) : '__other__'
  const path = selected === '__other__' ? await io.file('Path to the recovery private key', undefined, true) : selected
  await checkPrivateKey(io, path, saved)
  io.success('Your local recovery key matches the public key in 1Password')
}

async function generateKey(io: IO) {
  const ssh = join(io.home, '.ssh')
  outsideCheckout(join(realpathSync(io.home), '.ssh'))
  mkdirSync(ssh, { mode: 0o700, recursive: true })
  check(lstatSync(ssh).isDirectory(), 'Choose a regular .ssh directory for the new recovery key.')
  outsideCheckout(join(realpathSync(ssh), 'id_ed25519'))
  const path = join(mkdtempSync(join(ssh, 'homelab-recovery-')), 'id_ed25519')
  io.note(ownerCopy.keyLocation(path), 'LAN recovery key')
  await io.openSSH(['-t', 'ed25519', '-a', '64', '-f', path, '-C', 'homelab-recovery'])
  io.cancelHint = 'Your key is saved at ' + path + '. Run setup again and select its .pub file to continue.'
  // An empty passphrase is possible even in interactive OpenSSH. Keep the
  // new pair and let its owner protect it in place before enrolling it.
  while (await io.unlocksWithoutPassphrase(path)) {
    io.warn('Choose a nonempty passphrase to protect your new recovery key.')
    await io.openSSH(['-p', '-a', '64', '-f', path])
  }
  return path
}

async function publicKey(io: IO) {
  const ssh = join(io.home, '.ssh')
  const choices = publicFiles(io)
  const selected = await io.choose(
    'Choose a public SSH key for emergency LAN root access (keep the private key on your computer)',
    [
      ...choices.map(name => ({ value: join(ssh, name), label: name, hint: '~/.ssh/' + name })),
      { value: '__generate__', label: ownerCopy.generateKey },
      { value: '__other__', label: 'Enter another .pub file path' },
    ],
  )
  const created = selected === '__generate__' ? await generateKey(io) : undefined
  const path = created ? created + '.pub' :
    selected === '__other__' ? await io.file('Path to the recovery public key (.pub)', /.+\.pub$/) : selected
  const key = readFileSync(localFile(path, 16384), 'utf8').trim()
  await verifyKey(io, key)
  const resumed = choices.some(name => /^homelab-recovery-[\w-]+[\\/]id_ed25519\.pub$/.test(name) && join(ssh, name) === path)
  if (created || resumed) {
    const privatePath = localFile(created ?? path.slice(0, -4))
    outsideCheckout(privatePath)
    if (resumed && await io.unlocksWithoutPassphrase(privatePath)) {
      await checkPrivateKey(io, privatePath, key)
      io.note(privatePath, 'This recovery key has no passphrase')
      await io.confirm('Use OpenSSH to protect this key with a passphrase before continuing?', {
        active: 'Yes, protect it', inactive: 'No, cancel',
      })
      await io.openSSH(['-p', '-a', '64', '-f', privatePath])
      check(!await io.unlocksWithoutPassphrase(privatePath), 'The key still needs a passphrase. Run setup again to protect it.')
    }
    await checkPrivateKey(io, privatePath, key)
  }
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
