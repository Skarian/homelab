import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { IO, Stop } from '../dist/io.mjs'
import { Providers, domain, id, zone } from './providers.mjs'
import { Vault, readField, batch } from '../dist/vault.mjs'
import { options } from '../dist/setup/wizard.mjs'
import { parseDrive } from '../dist/setup/drive.mjs'
import { rotationGroups } from '../dist/commands.mjs'

const staging = { staging: true }
const dry = { 'dry-run': true }
const rollouts = p => p.jobs.filter(j => j.display_title.startsWith('Credential rollout'))
const created = p => p.writes.filter(s => s.startsWith('cf-token'))
const revoked = p => p.writes.filter(s => s.startsWith('revoke'))
const all = { ...staging, all: true }

test('plan makes no writes, setup checks both environments, repeated setup makes zero writes', async t => {
  const p = new Providers(t)
  const before = p.snapshot()
  const plan = await p.execute('credentials status', staging)
  assert.equal(plan.data.domain, domain)
  assert.equal(plan.data.vaults.length, 3)
  assert.ok(plan.data.gaps.length)
  assert.match(plan.text, /3 Google Personal desktop apps for VM backups, disposable tests, and interactive staging/)
  assert.match(plan.text, /repository-scoped GitHub dispatch token/)
  await p.execute('init', { ...staging, ...dry })
  assert.deepEqual(p.snapshot(), before)
  await p.execute('init', staging)
  await p.proof()
  await p.proof('staging')
  assert.deepEqual(p.repoVars, { LAB_DOMAIN: domain })
  assert.deepEqual(p.vaults.map(v => v.name), [domain, domain + '-recovery', domain + '-staging'])
  assert.equal(Object.keys(p.tokens).length, 4)
  assert.equal(Object.keys(p.keys).length, 4)
  assert.deepEqual(p.buckets, ['homelab-recovery', 'homelab-state'])
  assert.equal(p.records.length, 1)
  assert.equal(p.services.length, 1)
  assert.equal(p.jobs.filter(j => j.display_title.startsWith('Credential check')).length, 2)
  assert.equal(p.jobs.filter(j => j.conclusion === 'skipped').length, 1)
  assert.deepEqual(p.items[p.vaults[1].id], {})
  for (const [name, target] of Object.entries(p.envs)) {
    assert.deepEqual(target.rules, [{ name: 'main', type: 'branch' }])
    assert.ok(Object.values(p.keys).some(k => k.subject === 'repo:' + p.repo + ':environment:' + name))
    assert.equal(p.state().checks[name].passed, true)
  }
  assert.deepEqual(p.access[p.secrets.OP_SERVICE_ACCOUNT_TOKEN], [domain + ':read_items', domain + '-recovery:read_items,write_items'])
  assert.deepEqual(p.access[p.secrets.STAGING_VAULT_TOKEN], [domain + '-staging:read_items'])
  const after = p.snapshot()
  await p.execute('init', staging)
  assert.deepEqual((await p.execute('credentials status', staging)).data.prepare, [])
  assert.deepEqual((await p.execute('credentials status')).data.gaps, [])
  await p.rotate([], { ...all, ...dry })
  assert.deepEqual(p.snapshot(), after)
})

test('new fork ignores upstream domain, pages through zones and remembers its own selection', async t => {
  const p = new Providers(t)
  p.repo = 'Another-Owner/private-lab'
  const [original] = p.zones
  p.zones = Array.from({ length: 50 }, (_, i) => ({ ...original, name: 'a' + i + '.example', id: id(i) }))
  p.zones.push(original, { ...original, name: 'pending.test', status: 'pending' })
  p.choice = '51'
  writeFileSync(p.path, 'upstream.example\n')
  const plan = await p.execute('init', dry)
  assert.equal(plan.data.domain, domain)
  assert.equal(readFileSync(p.path, 'utf8'), 'upstream.example\n')
  await p.execute('init', { domain })
  assert.equal(readFileSync(p.path, 'utf8'), domain + '\n')
  assert.equal(p.state().binding.zone, zone)
  assert.equal(p.state().target.repo, p.repo)
  p.choice = '1'
  const state = p.snapshot()
  await p.execute()
  assert.deepEqual(p.snapshot(), state)
  p.zones[50] = { ...original, id: id(111) }
  await assert.rejects(p.execute(), /Cloudflare account does not match/)
})

test('Tailscale descriptions fit the API while exact GitHub subjects and existing labels survive', async t => {
  for (const repo of ['owner/homelab', 'owner/my.home_lab', 'owner/' + 'x'.repeat(90)]) {
    const p = new Providers(t)
    p.repo = repo
    await p.execute()
    const trusted = Object.values(p.keys).find(k => k.keyType === 'federated')
    assert.equal(trusted.subject, 'repo:' + repo + ':environment:production')
    if (repo === 'owner/homelab') assert.equal(trusted.description, 'homelab-production-owner-homelab')
    const before = p.snapshot()
    await p.execute()
    assert.deepEqual(p.snapshot(), before)
  }
})

test('an unexpected service list cannot overwrite an existing Tailscale service or publish DNS', async t => {
  const p = new Providers(t)
  const request = p.request.bind(p)
  p.request = async (host, path, opts) => path === '/api/v2/tailnet/-/services'
    ? { services: [] } : request(host, path, opts)
  await assert.rejects(p.execute('init', staging), /Could not read the Tailscale service list/)
  assert.deepEqual(p.services, [])
  assert.deepEqual(p.records, [])
  p.request = request
  await p.execute('init', staging)
  assert.equal(p.services.length, 1)
  assert.equal(p.records.length, 1)
})

test('invalid domain, declined consent and local edits stop before writes', async t => {
  const p = new Providers(t)
  writeFileSync(p.path, 'upstream.example\n')
  const old = p.snapshot()
  await assert.rejects(p.execute('init', { domain: 'other.example' }), /active Cloudflare/)
  p.decline = 'Apply these'
  await assert.rejects(p.execute(), /Cancelled/)
  p.dirty = true
  await assert.rejects(p.execute(), /Local config/)
  assert.deepEqual(p.snapshot(), old)
})

test('first-run owner decisions and recovery key validation precede every write', async t => {
  const p = new Providers(t)
  writeFileSync(p.path, 'upstream.example\n')
  const before = p.snapshot()
  const plan = await p.execute('init', dry)
  assert.match(plan.text, /recovery SSH public key/)
  assert.match(plan.text, /2 Google Personal desktop apps for VM backups and disposable tests/)
  for (const step of ['both contact email addresses', 'Let’s Encrypt agreement']) {
    p.decline = step
    await assert.rejects(p.execute(), { exit: 130 })
    assert.deepEqual(p.snapshot(), before)
  }
  p.decline = ''
  writeFileSync(join(p.home, '.ssh/key.pub'), 'not an OpenSSH public key')
  await assert.rejects(p.execute(), /single OpenSSH public key/)
  assert.deepEqual(p.snapshot(), before)
  assert.equal(p.writes.length, 0)
})

test('missing file and blank path do not expose paths or accept the working directory', async t => {
  const p = new Providers(t)
  p.ask = async () => join(p.home, 'NEVER_ECHO.pub')
  await assert.rejects(IO.prototype.file.call(p, 'Path'), e => {
    assert.doesNotMatch(e.message, /NEVER_ECHO/)
    return /path and permissions/.test(e.message)
  })
  p.ask = async () => ''
  await assert.rejects(IO.prototype.file.call(p, 'Path'), { exit: 130 })
})

test('partial labs reject unusable saved values before any setup changes or new consent', async t => {
  const drive = n => '[gdrive]\ntype = drive\nscope = drive.file\nclient_id = 123-app' + n +
    '.apps.googleusercontent.com\nclient_secret = synthetic\ntoken = {"refresh_token":"synthetic"}\n'
  for (const [entries, reason] of [
    [{ backup: { 'rclone-config': drive(1).replace('drive.file', 'drive') } }, /backup\/rclone-config.*drive.file/],
    [{ backup: { 'rclone-config': drive(1) }, 'vm-backup': { 'rclone-config': drive(2) } }, /separate Google Cloud/],
    [{ terraform: { 'access-key-id': id(1) } }, /incomplete credential in terraform/],
    [{ terraform: { 'secret-access-key': 'synthetic' } }, /incomplete credential in terraform/],
    [{ tailscale: { 'client-secret': 'synthetic' } }, /incomplete credential in tailscale/],
    [{ dashboards: { owner: 'broken' } }, /dashboards\/owner/],
    [{ dashboards: { email: 'broken' } }, /dashboards\/email/],
    [{ monitoring: { email: 'broken' } }, /monitoring\/email/],
  ]) {
    const p = new Providers(t)
    const vault = JSON.parse(p.op(['vault', 'create', domain]))
    for (const [title, values] of Object.entries(entries))
      p.op(['item', 'create', '-', '--vault', vault.id], { title, category: 'LOGIN',
        fields: Object.entries(values).map(([label, value]) => ({ label, value, type: 'CONCEALED' })) })
    const before = p.snapshot()
    for (const args of [dry, {}]) await assert.rejects(p.execute('init', args), reason)
    assert.deepEqual(p.snapshot(), before)
    assert.equal(p.consent, 0)
  }
})

test('setup resumes after pinning a zone and losing a vault write response', async t => {
  const p = new Providers(t)
  p.lost = 'cloudflare'
  await assert.rejects(p.execute(), /Lost vault reply/)
  const id = p.item(0, 'cloudflare').id
  assert.equal(p.repoVars.LAB_DOMAIN, domain)
  assert.ok(p.state().issuing.deploy)
  await p.execute()
  assert.equal(p.item(0, 'cloudflare').id, id)
  assert.equal(created(p).length, 4)
  assert.deepEqual(p.state().issuing, {})
  await p.proof()
})

test('an unsaved one-time token is reclaimed only after confirmation and a fresh read', async t => {
  const p = new Providers(t)
  p.lostIssue = true
  await assert.rejects(p.execute(), /Lost credential reply/)
  const [orphan] = Object.keys(p.tokens)
  p.decline = 'Unused deploy'
  await assert.rejects(p.execute(), /Earlier changes are saved.*homelab init/)
  assert.equal(revoked(p).length, 0)
  p.decline = ''
  await p.execute()
  assert.deepEqual(revoked(p), ['revoke ' + orphan])
  assert.equal(Object.keys(p.tokens).length, 4)
})

test('two computers finishing the same setup never leave a saved credential that was revoked', async t => {
  const saves = (args, opts) => args[0] === 'item' && ['create', 'edit'].includes(args[1]) &&
    opts?.data?.fields?.some(f => /^homelab-(?!setup|check)/.test(f.label))
  // Pause the first computer before or after it saves a new token while a
  // second one takes over, optionally stopping that one partway through.
  for (const after of [false, true]) for (const stop of [0, 1, 2, 3]) {
    const p = new Providers(t)
    p.listingDelay = 0
    const run = p.run.bind(p)
    let raced = false
    const other = Object.assign(Object.create(p), { run })
    let seen = 0
    other.request = async (...args) => {
      const deleting = args[2]?.method === 'DELETE'
      if (deleting && stop === 1) throw new Stop('second computer stopped before revoking')
      const issuing = args[2]?.method === 'POST' && /\/tokens$|\/keys$/.test(args[1])
      const result = await p.constructor.prototype.request.apply(p, args)
      if (deleting && stop === 2) throw new Stop('second computer stopped after revoking')
      if (issuing && stop === 3 && ++seen === 1) throw new Stop('second computer stopped after issuing')
      return result
    }
    p.run = async (tool, args, opts) => {
      if (raced || tool !== 'op' || !saves(args, opts)) return run(tool, args, opts)
      raced = true
      const result = after ? run(tool, args, opts) : undefined
      try { await other.execute() } catch (error) { assert.ok(error instanceof Stop, error.stack) }
      return after ? result : run(tool, args, opts)
    }
    try { await p.execute() } catch (error) { assert.ok(error instanceof Stop, error.stack) }
    assert.ok(raced)
    p.run = run
    await p.execute()
    await p.proof()
    const label = JSON.stringify({ after, stop })
    const live = new Set([...Object.keys(p.tokens), ...Object.keys(p.keys)])
    let checked = 0
    for (const item of Object.values(p.items[p.vaults[0].id])) for (const f of item.fields) {
      if (!/^homelab-(?!setup|check)/.test(f.label) || !f.value.startsWith('{')) continue
      const { id } = JSON.parse(f.value)
      assert.ok(live.has(id), label + ' ' + item.title + ' was revoked')
      checked++
    }
    assert.ok(checked >= 5, label + ' checked ' + checked)
    assert.equal(p.state().replacing, undefined, label)
    const names = [...Object.values(p.tokens).map(v => v.name), ...Object.values(p.keys).map(v => v.description)]
    assert.equal(new Set(names).size, names.length)
    const settled = p.snapshot()
    await p.execute()
    assert.deepEqual(p.snapshot(), settled, label)
  }
})

test('a missing or changed vault, domain or protected branch never silently rebinds', async t => {
  const p = new Providers(t)
  await p.execute('init', staging)
  const before = p.writes.length
  p.envs.production.variables.LAB_DOMAIN = 'another.test'
  await assert.rejects(p.execute(), /differs/)
  delete p.envs.production.variables.LAB_DOMAIN
  p.envs.production.rules[0].name = '*'
  await assert.rejects(p.execute(), /main branch/)
  p.envs.production.rules[0].name = 'main'
  p.envs.staging.variables.STAGING_VAULT = 'wrong'
  await assert.rejects(p.execute('init', staging), /inaccessible/)
  p.envs.production.variables.RECOVERY_VAULT_ID = 'd'.repeat(26)
  await assert.rejects(p.execute(), /inaccessible/)
  assert.equal(p.writes.length, before)
})

test('legacy staging vault is preserved only with its existing service account binding', async t => {
  const p = new Providers(t)
  await p.execute('init', staging)
  delete p.envs.staging.variables.STAGING_VAULT
  p.vaults[2].name = 'homelab-staging'
  const token = p.secrets.STAGING_VAULT_TOKEN
  p.access[token] = ['homelab-staging:read_items']
  await p.execute('init', staging)
  assert.equal(p.envs.staging.variables.STAGING_VAULT, 'homelab-staging')
  assert.equal(p.secrets.STAGING_VAULT_TOKEN, token)
  await p.proof('staging')
  const other = new Providers(t)
  other.op(['vault', 'create', 'homelab-staging'])
  const preview = await other.execute('credentials status', staging)
  assert.equal(preview.data.vaults[2].name, domain + '-staging')
})

test('GitHub repository-scope secrets, foreign Workers and pending enrollments block changes', async t => {
  const p = new Providers(t)
  p.shared = [{ name: 'OP_SERVICE_ACCOUNT_TOKEN' }]
  await assert.rejects(p.execute(), /repository scope/)
  assert.equal(p.writes.length, 0)
  p.shared = []
  await p.execute()
  p.worker = true
  await assert.rejects(p.rotate(['access']), /Production status and the published enrollment Worker disagree/)
  p.active()
  p.fleet.first.state = 'joined'
  const state = p.snapshot()
  await assert.rejects(p.rotate(['access']), /pending enrollments[\s\S]*first is joined/)
  assert.deepEqual(p.snapshot(), state)
})

test('verified lab items cannot be silently regenerated or verified under another identity', async t => {
  const p = new Providers(t)
  await p.execute()
  const entry = p.item(0, 'monitoring')
  for (const change of [{ LAB_DOMAIN: 'other.example' }, { TARGET: 'staging' }, { RECOVERY_VAULT_ID: p.vaults[0].id },
    { GITHUB_REPOSITORY: 'some/other' }, { TICKET: id(999) }])
    await assert.rejects(p.proof('production', change))
  entry.version++
  await assert.rejects(p.proof(), /Unexpected credential item/)
  delete p.items[p.vaults[0].id][entry.id]
  const old = p.snapshot()
  await assert.rejects(p.execute(), /original production monitoring/)
  assert.deepEqual(p.snapshot(), old)
})

test('a later saved Drive grant reserves its project before the first consent and a retry can finish', async t => {
  const p = new Providers(t)
  const vault = JSON.parse(p.op(['vault', 'create', domain]))
  const config = '[gdrive]\ntype = drive\nscope = drive.file\nclient_id = 111-old.apps.googleusercontent.com\n' +
    'client_secret = synthetic\ntoken = {"refresh_token":"synthetic"}\n'
  p.op(['item', 'create', '-', '--vault', vault.id], { title: 'backup', category: 'LOGIN',
    fields: [{ label: 'rclone-config', type: 'CONCEALED', value: config }] })
  p.decline = 'Open Google to create a separate project'
  await assert.rejects(p.execute(), /separate Google Cloud project/)
  assert.equal(p.item(0, 'vm-backup'), undefined)
  assert.ok(!p.writes.includes('consent'))
  assert.match((await p.execute('init', dry)).text, /a Google Personal desktop app for VM backups/)
  await p.execute()
  assert.equal(readField(p.item(0, 'backup'), 'rclone-config'), config)
  assert.equal(p.writes.filter(w => w === 'consent').length, 1)
  await p.proof()
})

test('a conflicting staging pin cannot leave a saved grant that blocks retries', async t => {
  for (const field of ['STAGING_DRIVE_CLIENT_ID', 'STAGING_DRIVE_ACCOUNT']) {
    const p = new Providers(t)
    p.repoVars[field] = 'different'
    await assert.rejects(p.execute('init', staging), /Unexpected staging Google Drive grant/)
    assert.equal(p.item(2, 'backup'), undefined)
    assert.equal(p.writes.filter(w => w === 'consent').length, field.endsWith('ID') ? 2 : 3)
    p.repoVars[field] = field.endsWith('ID') ? '333-abc.apps.googleusercontent.com' : 'same-google-owner'
    p.consent = 2
    await p.execute('init', staging)
    await p.proof('staging')
  }
})

test('incomplete Google Desktop clients fail before opening rclone consent', async t => {
  const p = new Providers(t)
  const run = p.run.bind(p)
  p.run = (tool, ...args) => {
    if (tool === 'rclone') assert.fail('rclone started without a complete Desktop client')
    return run(tool, ...args)
  }
  for (const payload of [null, { installed: { client_id: '123-app.apps.googleusercontent.com' } }]) {
    p.file = async () => {
      const path = join(p.cwd, 'client.json')
      writeFileSync(path, JSON.stringify(payload))
      return path
    }
    await assert.rejects(p.execute(), /Google Desktop client JSON/)
  }
})

test('Drive scope and app-per-purpose isolation fail closed with one Google account', async t => {
  for (const [fault, reason] of [['sameProject', /separate Google Cloud/], ['wrongScope', /extra scopes/],
    ['readable', /isolation could not be confirmed/]]) {
    const p = new Providers(t)
    p[fault] = true
    p.decline = 'Open Google to create a separate project'
    await assert.rejects(p.execute('init', staging), reason)
    assert.equal(p.item(2, 'backup'), undefined)
    assert.equal(p.secrets.STAGING_VAULT_TOKEN, undefined)
  }
})

test('Drive consent requires fresh offline access without extra rclone options', async t => {
  const p = new Providers(t)
  await p.execute()
  const config = readField(p.item(0, 'vm-backup'), 'rclone-config')
  const { refresh } = parseDrive(config)
  for (const extra of ['team_drive = shared', 'use_trash = false', 'client_id = other', '[another]'])
    assert.throws(() => parseDrive(config + extra))
  for (const value of [refresh, '']) {
    p.forcedRefresh = value
    await assert.rejects(p.rotate(['drive']), /offline/)
    assert.equal(readField(p.item(0, 'vm-backup'), 'rclone-config'), config)
  }
})

test('failed verification keeps old tokens and retry reuses replacements', async t => {
  const p = new Providers(t)
  await p.execute()
  const original = Object.keys(p.tokens)
  p.failCheck = true
  await assert.rejects(p.rotate(['cloudflare']), /did not pass/)
  const batch = p.state().rotation.id
  assert.equal(revoked(p).length, 0)
  assert.equal(created(p).length, 8)
  await assert.rejects(p.rotate(['github']), /same groups/)
  await assert.rejects(p.execute(), /pending/)
  p.failCheck = false
  await p.rotate()
  assert.equal(p.state().last.id, batch)
  assert.equal(created(p).length, 8)
  assert.deepEqual(revoked(p), original.map(id => 'revoke ' + id))
})

test('staging-only rotation never dispatches a production job', async t => {
  const p = new Providers(t)
  await p.execute('init', staging)
  p.active()
  const n = p.jobs.length, production = structuredClone(p.state().checks.production)
  await p.rotate(['staging'])
  assert.deepEqual(p.state().checks.production, production)
  assert.deepEqual(p.jobs.slice(n).map(j => j.inputs.target), ['staging'])
  assert.equal(rollouts(p).length, 0)
})

test('routine offline rotation preserves Drive clients, GitHub token, service accounts and SSH', async t => {
  const p = new Providers(t)
  await p.execute()
  const unchanged = ['github', 'recovery', 'backup', 'vm-backup'].map(title => structuredClone(p.item(0, title)))
  const access = structuredClone(p.access)
  const old = readField(p.item(0, 'installer'), 'otp')
  await p.rotate()
  assert.notEqual(readField(p.item(0, 'installer'), 'otp'), old)
  assert.deepEqual(p.state().last.groups, ['access', 'cloudflare', 'tailscale'])
  assert.deepEqual(p.access, access)
  for (const item of unchanged) assert.deepEqual(p.item(0, item.title), item)
  await assert.rejects(p.rotate(['platform']), /offline/)
  assert.throws(() => options('credentials rotate', { all: true }, ['drive']))
  assert.throws(() => options('credentials rotate', {}, ['unknown']))
})

test('all groups resume after a lost workflow receipt without a second rollout', async t => {
  const p = new Providers(t)
  await p.execute('init', staging)
  p.active()
  p.lostDeploy = true
  await assert.rejects(p.rotate([], all), /unconfirmed/)
  assert.equal(rollouts(p).length, 1)
  const rotation = p.state().rotation
  assert.deepEqual(rotation.groups, [...rotationGroups].sort())
  assert.equal(revoked(p).length, 0)
  await p.rotate([], staging)
  assert.equal(rollouts(p).length, 1)
  assert.equal(p.state().last.deployment.run, rollouts(p)[0].id)
  assert.equal(revoked(p).length, 6)
  assert.equal(created(p).length, 8)
  assert.equal(p.state().rotation, undefined)
  await p.proof()
  await p.proof('staging')
})

test('successful credential check alone cannot authorize retirement after a failed rollout', async t => {
  const p = new Providers(t)
  await p.execute()
  p.active()
  p.failDeploy = true
  await assert.rejects(p.rotate(['cloudflare']), /did not pass/)
  assert.ok(p.state().checks.production.passed)
  assert.equal(revoked(p).length, 0)
  p.failDeploy = false
  await p.rotate()
  assert.equal(rollouts(p).length, 2)
  assert.equal(revoked(p).length, 4)
  assert.equal(created(p).length, 8)
})

test('optimistic vault edits preserve unrelated fields and reject parallel changes, archives and attachments', async t => {
  const p = new Providers(t)
  p.op(['vault', 'create', domain])
  const vault = await Vault.open(p, domain, p.vaults, ['worker'])
  await vault.put('worker', { password: 'a'.repeat(48), unrelated: 'preserve' })
  const entry = p.item(0, 'worker')
  await vault.put('worker', { password: 'c'.repeat(48) })
  assert.equal(vault.get('worker', 'unrelated'), 'preserve')
  assert.equal(vault.items.worker.id, entry.id)
  p.item(0, 'worker').version++
  await assert.rejects(vault.put('worker', { password: 'b'.repeat(48) }), /Another process/)
  const item = p.item(0, 'worker')
  item.state = 'ARCHIVED'
  await assert.rejects(vault.load(), /archived/)
  item.state = 'ACTIVE'
  item.title = 'Worker'
  await assert.rejects(vault.load(), /renamed/)
  item.title = 'worker'
  p.items[vault.id].other = item
  await assert.rejects(vault.load(), /duplicate/)
  delete p.items[vault.id].other
  for (const key of ['files', 'passkeys']) {
    await vault.load()
    vault.items.worker[key] = [{}]
    await assert.rejects(vault.put('worker', { password: 'different' }), /passkeys/)
  }
})

test('1Password batch decoding accepts arrays and adjacent documents only when complete', () => {
  const items = [{ text: '}}"[\\{' }, { title: 'worker' }]
  assert.deepEqual(batch(JSON.stringify(items)), items)
  assert.deepEqual(batch(items.map(item => JSON.stringify(item, null, 2)).join('\r\n')), items)
  for (const raw of ['{"incomplete":', '{} garbage', 'not json', '[{]']) assert.throws(() => batch(raw))
})
