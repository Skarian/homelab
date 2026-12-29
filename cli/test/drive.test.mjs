import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { parseDrive } from '../dist/setup/drive.mjs'
import { readField } from '../dist/vault.mjs'
import { Providers, secret } from './providers.mjs'

const personal = 'https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop'
const email = 'personal@example.test'
const accountPrompt = 'Use this Google account'
const grant = (p, title, vault = 0) => readField(p.item(vault, title), 'rclone-config')
const client = n => n + '-abc.apps.googleusercontent.com'
const count = (p, str) => p.prompts.filter(line => line.includes(str)).length
const consents = p => p.writes.filter(w => w === 'consent').length

function driveReply(p, reply) {
  const original = p.request.bind(p)
  p.request = async (host, path, opts) => {
    const data = await original(host, path, opts)
    if (host !== 'www.googleapis.com' || !path.startsWith('/drive/v3/about?')) return data
    return reply(data, opts.bearer)
  }
}

function rejectRefresh(p, config, reason = 'invalid_grant') {
  const original = p.request.bind(p)
  const { refresh } = parseDrive(config)
  p.request = async (host, path, opts) => {
    if (host === 'oauth2.googleapis.com' && path === '/token' &&
      new URLSearchParams(opts.data).get('refresh_token') === refresh) {
      assert.ok(opts.accept?.includes(400))
      return { error: reason, error_description: secret }
    }
    return original(host, path, opts)
  }
}

function downloads(t, p, inside = false) {
  if (!inside) {
    const home = p.home = mkdtempSync(join(tmpdir(), 'homelab download test '))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    mkdirSync(join(home, '.ssh'))
    writeFileSync(join(home, '.ssh/key.pub'), 'ssh-ed25519 AAAA')
  }
  const dir = join(p.home, 'Downloads')
  mkdirSync(dir)
  writeFileSync(join(dir, 'something-private.json'), secret)
  return (id, actual = id, suffix = '') => {
    const path = join(dir, 'client_secret_' + client(id) + suffix + '.json')
    writeFileSync(path, JSON.stringify({ installed: { client_id: client(actual), client_secret: secret } }))
    return path
  }
}

test('one Personal project for each missing purpose, one confirmation per Google account, no private data in receipts', async t => {
  const p = new Providers(t)
  const fresh = downloads(t, p)
  const old = fresh(999)
  await wait(25)
  const pages = [], files = []
  const guide = p.guide.bind(p)
  p.guide = (url, ...args) => {
    if (url.startsWith('https://console.cloud.google.com/')) pages.push(url)
    guide(url, ...args)
  }
  const choose = p.choose.bind(p)
  p.choose = async (question, choices) => {
    if (!question.includes('import the Google client')) return choose(question, choices)
    assert.equal(pages.at(-1), personal)
    await wait(25)
    const id = [111, 222, 333][files.length]
    files.push(fresh(id, id, files.length === 1 ? ' (1)' : ''))
    return 'download'
  }
  const file = p.file.bind(p)
  p.file = message => {
    assert.doesNotMatch(message, /Desktop client/)
    return file(message)
  }
  const plan = await p.execute('init', { staging: true, 'dry-run': true })
  assert.deepEqual(pages, [])
  assert.equal(files.length, 0)
  assert.match(plan.text, /management and backup VMs.*home\.example\.test.*backup\.example\.test.*either VM is compromised.*any DNS record in example\.test/)
  assert.doesNotMatch(plan.text, /Desktop client JSON|[Pp]ublish.*[Pp]roduction/)
  const result = await p.execute('init', { staging: true })
  assert.deepEqual(pages, [personal, personal, personal])
  assert.equal(count(p, accountPrompt), 1)
  const log = p.output.join('\n')
  assert.equal(p.output.filter(line => line.includes('remove its downloaded JSON file')).length, 3)
  assert.match(log, /Account\s+personal@example\.test/)
  assert.match(log, /Destination\s+My Drive/)
  assert.match(log, /Storage\s+3\.50 TiB free of 5\.00 TiB/)
  assert.ok(!JSON.stringify([result, p.snapshot()]).includes(email))
  const connections = [grant(p, 'vm-backup'), grant(p, 'backup'), grant(p, 'backup', 2)]
  assert.deepEqual(connections.map(config => parseDrive(config).client), [111, 222, 333].map(client))
  assert.equal(p.envs.staging.variables.STAGING_DRIVE_CLIENT_ID, client(333))
  assert.equal(p.envs.staging.variables.STAGING_DRIVE_ACCOUNT, 'same-google-owner')
  for (const path of [old, ...files]) assert.ok(readFileSync(path, 'utf8').includes(secret))
  const before = p.snapshot()
  await p.execute('init', { staging: true })
  assert.deepEqual(p.snapshot(), before)
  assert.equal(count(p, accountPrompt), 1)
  assert.equal(pages.length, 3)
  assert.equal(consents(p), 3)
})

test('old, ambiguous and inaccessible downloads fall back to the file the owner picks', async t => {
  for (const mode of ['old', 'ambiguous', 'unavailable', 'manual']) {
    const p = new Providers(t)
    const fresh = downloads(t, p)
    if (mode === 'old') fresh(888)
    if (mode === 'unavailable') rmSync(join(p.home, 'Downloads'), { recursive: true })
    await wait(25)
    const choose = p.choose.bind(p)
    p.choose = async (question, choices) => {
      if (!question.includes('import the Google client')) return choose(question, choices)
      if (mode === 'ambiguous' || mode === 'manual') {
        await wait(25)
        fresh(888)
        if (mode === 'ambiguous') fresh(999)
      }
      return mode === 'manual' ? 'path' : 'download'
    }
    p.decline = accountPrompt
    await assert.rejects(p.execute(), { exit: 130 })
    assert.equal(p.consent, 1)
    assert.equal(grant(p, 'vm-backup'), '')
    assert.equal(grant(p, 'backup'), '')
    assert.equal(consents(p), 1)
    assert.equal(p.output.some(line => line.includes('identify a single new')), mode !== 'manual')
  }
})

test('an unexpected client inside a Google download or a download inside Git cannot start rclone', async t => {
  for (const inside of [true, false]) {
    const p = new Providers(t)
    const fresh = downloads(t, p, inside)
    const choose = p.choose.bind(p)
    p.choose = async (question, choices) => {
      if (!question.includes('import the Google client')) return choose(question, choices)
      await wait(25)
      fresh(111, 222)
      return 'download'
    }
    await assert.rejects(p.execute(), inside ? /outside your Git/ : /match its filename/)
    assert.equal(consents(p), 0)
  }
})

test('the wizard needs a verifiable email before binding a new account, even with --yes', async t => {
  for (const address of [undefined, 'wrong', 'user@domain.test\nspoof', '\x1b[31mbad@domain.test']) {
    const p = new Providers(t)
    p.yes = true
    driveReply(p, data => ({ ...data, user: { ...data.user, emailAddress: address } }))
    await assert.rejects(p.execute(), /email address/)
    assert.equal(grant(p, 'vm-backup'), '')
    assert.equal(count(p, accountPrompt), 0)
    assert.doesNotMatch(p.output.join('\n'), /spoof|bad@domain/)
  }
})

test('a second Google account needs separate consent before saving, with resume on the first account', async t => {
  const p = new Providers(t)
  let other = true
  driveReply(p, (data, id) => other && id === client(222)
    ? { user: { permissionId: 'other-owner', emailAddress: 'other@example.test' } } : data)
  p.decline = accountPrompt + ' for disposable tests'
  await assert.rejects(p.execute(), { exit: 130 })
  assert.match(p.output.join('\n'), /different account for disposable tests[\s\S]*other@example\.test/)
  assert.equal(count(p, accountPrompt), 2)
  const production = grant(p, 'vm-backup')
  assert.ok(production)
  assert.equal(grant(p, 'backup'), '')
  other = false
  p.consent = 1
  await p.execute()
  assert.equal(grant(p, 'vm-backup'), production)
  assert.equal(parseDrive(grant(p, 'backup')).client, client(222))
  assert.equal(consents(p), 3)
})

test('a wrong account and an already used Google project can both be corrected in one run', async t => {
  const p = new Providers(t)
  const file = p.file.bind(p), choose = p.choose.bind(p)
  const selection = [0, 1, 1, 2] // Wrong account, replacement, duplicate, then separate test app.
  p.file = async message => {
    if (message.includes('Desktop client')) {
      assert.ok(selection.length)
      p.consent = selection.shift()
    }
    return file(message)
  }
  let retry = true
  p.choose = async (message, choices, initial) => {
    if (retry && message.startsWith(accountPrompt)) {
      assert.equal(initial, 'stop')
      assert.ok(choices.some(c => c.value === 'retry'))
      assert.equal(grant(p, 'vm-backup'), '')
      retry = false
      return 'retry'
    }
    return choose(message, choices, initial)
  }
  driveReply(p, (data, id) => id === client(111)
    ? { ...data, user: { permissionId: 'wrong-owner', emailAddress: 'other@example.test' } } : data)
  await p.execute()
  assert.equal(consents(p), 3)
  assert.equal(count(p, 'Open Google to create a separate project'), 1)
  assert.equal(parseDrive(grant(p, 'vm-backup')).client, client(222))
  assert.equal(parseDrive(grant(p, 'backup')).client, client(333))
  assert.doesNotMatch(JSON.stringify(p.snapshot()), /wrong-owner|other@example\.test/)
  await p.proof()
})

test('legacy clients keep access, unknown quota stays unknown and renewal cannot change accounts', async t => {
  const p = new Providers(t)
  p.partialLab()
  const legacy = grant(p, 'backup')
  const before = p.snapshot()
  const plan = await p.execute('init', { 'dry-run': true })
  assert.match(plan.text, /Verify the saved Google account for disposable tests and save its ID in 1Password/)
  assert.deepEqual(p.snapshot(), before)
  let wrong = false
  driveReply(p, data => ({ user: wrong ? { ...data.user, permissionId: 'different-account' } : data.user }))
  await p.execute()
  assert.equal(consents(p), 1)
  assert.equal(grant(p, 'backup'), legacy)
  assert.match(p.output.join('\n'), /Google did not report available space/)
  const current = grant(p, 'vm-backup')
  wrong = true
  await assert.rejects(p.rotate(['drive']), /original Google Drive account/)
  assert.equal(grant(p, 'vm-backup'), current)
  assert.equal(grant(p, 'backup'), legacy)
  assert.equal(count(p, accountPrompt), 1)
})

test('a rejected legacy login can be reconnected during init without creating a second app or repeating earlier work', async t => {
  const p = new Providers(t)
  p.partialLab()
  const old = grant(p, 'backup')
  rejectRefresh(p, old)
  await p.execute('init', { 'dry-run': true })
  assert.equal(consents(p), 0)
  p.yes = true
  p.decline = 'Reconnect disposable tests'
  await assert.rejects(p.execute(), { exit: 130 })
  const vm = grant(p, 'vm-backup')
  assert.ok(vm)
  assert.equal(consents(p), 1)
  assert.equal(grant(p, 'backup'), old)
  p.decline = 'original Google account for disposable tests'
  await assert.rejects(p.execute(), { exit: 130 })
  assert.equal(grant(p, 'backup'), old)
  p.decline = undefined
  await p.execute()
  const current = parseDrive(grant(p, 'backup'))
  assert.equal(current.client, parseDrive(old).client)
  assert.equal(current.secret, parseDrive(old).secret)
  assert.notEqual(current.refresh, parseDrive(old).refresh)
  assert.equal(grant(p, 'vm-backup'), vm)
  assert.equal(readField(p.item(0, 'backup'), 'homelab-account'), 'same-google-owner')
  assert.equal(count(p, 'import the Google client'), 1)
  assert.equal(count(p, 'temporary Tailscale API key'), 1)
  await p.proof()
  const before = p.snapshot()
  await p.execute()
  assert.deepEqual(p.snapshot(), before)
})

test('reconnecting a saved app still checks the original account, scope and offline access before writing', async t => {
  const p = new Providers(t)
  await p.execute()
  const vm = grant(p, 'vm-backup'), tests = grant(p, 'backup')
  rejectRefresh(p, vm)
  let wrong = true
  driveReply(p, data => wrong ? { ...data, user: { ...data.user, permissionId: 'other-owner' } } : data)
  await assert.rejects(p.execute(), /original Google Drive account/)
  wrong = false
  p.wrongScope = true
  await assert.rejects(p.execute(), /extra scopes/)
  p.wrongScope = false
  p.forcedRefresh = parseDrive(vm).refresh
  await assert.rejects(p.execute(), /offline grant/)
  assert.equal(grant(p, 'vm-backup'), vm)
  p.forcedRefresh = undefined
  await p.execute()
  assert.notEqual(grant(p, 'vm-backup'), vm)
  assert.equal(grant(p, 'backup'), tests)
  await p.proof()
})

test('a broken client or a rejected new token cannot trigger repeated sign-ins', async t => {
  const p = new Providers(t)
  await p.execute()
  const vm = grant(p, 'vm-backup')
  rejectRefresh(p, vm, 'invalid_client')
  await assert.rejects(p.execute(), /original Google app/)
  assert.equal(consents(p), 2)
  assert.equal(count(p, 'Reconnect'), 0)
  const request = p.request.bind(p)
  p.request = async (host, path, opts) => {
    if (host === 'oauth2.googleapis.com' && path === '/token') return { error: 'invalid_grant' }
    return request(host, path, opts)
  }
  await assert.rejects(p.execute(), /new sign-in/)
  assert.equal(consents(p), 3)
  assert.equal(count(p, 'Reconnect'), 1)
  assert.equal(grant(p, 'vm-backup'), vm)
})

test('an active backup VM needs a coordinated rotation to replace expired Drive access', async t => {
  const p = new Providers(t)
  await p.execute()
  p.active()
  const vm = grant(p, 'vm-backup')
  rejectRefresh(p, vm)
  await assert.rejects(p.execute(), /homelab credentials rotate drive/)
  assert.equal(grant(p, 'vm-backup'), vm)
  assert.equal(consents(p), 2)
  await p.rotate(['drive'])
  assert.notEqual(grant(p, 'vm-backup'), vm)
  assert.equal(p.state().rotation, undefined)
})

test('a backup with no saved account ID stays protected when deployments are paused', async t => {
  const p = new Providers(t)
  await p.execute()
  p.repoVars.LAB_VM_BACKUP = 'true'
  const vm = grant(p, 'vm-backup')
  const item = p.item(0, 'vm-backup')
  item.fields = item.fields.filter(f => f.label !== 'homelab-account')
  rejectRefresh(p, vm)
  const plan = await p.execute('init', { 'dry-run': true })
  assert.doesNotMatch(plan.text, /ask before reconnecting/)
  await assert.rejects(p.execute(), /saved account ID is missing/)
  assert.equal(grant(p, 'vm-backup'), vm)
  assert.equal(consents(p), 2)
})

test('reconnecting staging cannot skip the production isolation check or replace other grants', async t => {
  const p = new Providers(t)
  await p.execute('init', { staging: true })
  const vm = grant(p, 'vm-backup'), tests = grant(p, 'backup'), stage = grant(p, 'backup', 2)
  rejectRefresh(p, stage)
  p.readable = true
  await assert.rejects(p.execute('init', { staging: true }), /isolation could not be confirmed/)
  assert.equal(grant(p, 'backup', 2), stage)
  p.readable = false
  await p.execute('init', { staging: true })
  assert.notEqual(grant(p, 'backup', 2), stage)
  assert.equal(grant(p, 'vm-backup'), vm)
  assert.equal(grant(p, 'backup'), tests)
  await p.proof('staging')
})

test('available space counts Gmail and Photos, clamps over-quota accounts and leaves missing values unknown', async t => {
  for (const [storageQuota, expected] of [
    [{ limit: '16106127360', usage: '10737418240', usageInDrive: '0' }, /5\.00 GiB free of 15\.00 GiB/],
    [{ limit: '16106127360', usage: '17179869184' }, /0 B free of 15\.00 GiB/],
    [{ usage: '123' }, /Google did not report available space/],
    [{ limit: 'invalid', usage: '123' }, /Google did not report available space/],
  ]) {
    const p = new Providers(t)
    driveReply(p, data => ({ ...data, storageQuota }))
    p.decline = accountPrompt
    await assert.rejects(p.execute(), { exit: 130 })
    assert.match(p.output.join('\n'), expected)
    assert.equal(grant(p, 'vm-backup'), '')
    assert.ok(!p.output.some(line => line.includes('remove its downloaded JSON file')))
  }
})

test('a failed staging isolation check preserves the old working grant and resumes only the pending consent', async t => {
  const p = new Providers(t)
  const staging = { staging: true }
  await p.execute('init', staging)
  const previous = structuredClone(p.item(2, 'backup'))
  const marker = p.secrets.STAGING_DENIED_FILE
  p.readable = true
  await assert.rejects(p.rotate(['drive'], staging), /isolation could not be confirmed/)
  assert.deepEqual(p.item(2, 'backup'), previous)
  assert.equal(p.secrets.STAGING_DENIED_FILE, marker)
  const prod = grant(p, 'vm-backup'), tests = grant(p, 'backup')
  assert.equal(consents(p), 6)
  p.readable = false
  await p.rotate(['drive'], staging)
  assert.equal(consents(p), 7)
  assert.equal(grant(p, 'vm-backup'), prod)
  assert.equal(grant(p, 'backup'), tests)
  assert.notEqual(grant(p, 'backup', 2), readField(previous, 'rclone-config'))
  assert.equal(p.secrets.STAGING_DENIED_FILE, marker)
  assert.equal(p.state().rotation, undefined)
  await p.proof('staging')
})

test('an unexpected production marker stops staging rotation before it changes the staging vault', async t => {
  const p = new Providers(t)
  await p.execute('init', { staging: true })
  const previous = structuredClone(p.item(2, 'backup'))
  const marker = p.secrets.STAGING_DENIED_FILE
  p.marker = 'different-marker'
  await assert.rejects(p.rotate(['drive'], { staging: true }), /pinned staging marker changed/)
  assert.deepEqual(p.item(2, 'backup'), previous)
  assert.equal(p.secrets.STAGING_DENIED_FILE, marker)
})

test('Drive API activation can be retried using the same client and consent, without opening a page for other errors', async t => {
  for (const reason of ['accessNotConfigured', 'SERVICE_DISABLED', 'quotaExceeded']) {
    const p = new Providers(t)
    let first = true
    driveReply(p, data => {
      if (!first) return data
      first = false
      return { error: { message: secret, [reason === 'SERVICE_DISABLED' ? 'details' : 'errors']: [{ reason }] } }
    })
    if (reason === 'quotaExceeded') {
      await assert.rejects(p.execute(), /could not open My Drive/)
      assert.equal(count(p, 'check Drive again'), 0)
      assert.equal(grant(p, 'vm-backup'), '')
    } else {
      await p.execute()
      assert.match(p.output.join('\n'), /apis\/library\/drive\.googleapis\.com\?project=111/)
      assert.equal(count(p, 'check Drive again'), 1)
      assert.equal(consents(p), 2)
    }
  }
})
