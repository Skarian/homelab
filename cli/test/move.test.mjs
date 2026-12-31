import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { sha256, Stop } from '../dist/io.mjs'
import { starter } from '../dist/setup/create.mjs'
import { readField } from '../dist/vault.mjs'
import { checkRequest } from './contracts/check.mjs'
import { account, domain, secret, zone } from './providers.mjs'
import { Standalone } from './rehearsal/github.mjs'

const name = 'homelab-config', repo = 'owner/' + name, from = 'owner/homelab'
const oldSubject = 'repo:' + from + ':environment:production'
const listing = (key, rows) => ({ [key]: rows, total_count: rows.length })
const values = data => Object.entries(data).map(([name, value]) => ({ name, value }))
const policy = { deployment_branch_policy: { custom_branch_policies: true, protected_branches: false } }

// The state left by setup that stopped in a combined repository: a receipt with
// bindings, domain and agreement set, credentials from an earlier workflow and
// no vault or tailnet variables. Any write to the old repository fails.
class Unfinished extends Standalone {
  listingDelay = 0
  seen = 0
  issued = new Map()
  revoked = []
  old = { hosts: '{}\n', runs: [], repo: { LAB_DOMAIN: domain },
    env: { ACME_TERMS: 'https://letsencrypt.org/documents/old.pdf', CLOUDFLARE_ACCOUNT_ID: account, CLOUDFLARE_ZONE_ID: zone,
      TAILSCALE_FEDERATED_CLIENT_ID: 'old1', TAILSCALE_FEDERATED_AUDIENCE: 'aud-old1' },
    secrets: { OP_SERVICE_ACCOUNT_TOKEN: '2026-12-13T00:00:00Z' }, environments: ['production'] }

  constructor(t, edit = () => {}) {
    super(t)
    this.partialLab()
    this.envs = {}
    const recovery = JSON.parse(this.op(['vault', 'create', domain + '-recovery'])).id
    this.keys.old1 = { id: 'old1', keyType: 'federated', subject: oldSubject, audience: 'aud-old1', description: 'Homelab deploy', scopes: ['auth_keys'], tags: ['tag:ci'] }
    this.keys.other = { ...this.keys.old1, id: 'other', subject: 'repo:owner/website:environment:production' }
    const state = { target: { repo: from, domain }, binding: { account, zone, tailnet: 'lab.ts.net', lab: this.vaults[0].id, recovery },
      trust: { production: ['old1', 'aud-old1'] }, checks: { production: { passed: true, fingerprint: 'f'.repeat(64), ticket: 'a'.repeat(32) } },
      preflight: { binding: 'old', attempts: {} } }
    edit(this, state)
    const proof = { repo: from, domain, environment: 'production', vault: this.vaults[0].id, items: {} }
    this.op(['item', 'create', '-', '--vault', this.vaults[0].id], { title: 'homelab-setup', category: 'LOGIN',
      fields: Object.entries({ receipts: state, 'homelab-check': proof }).map(([label, value]) => ({ label, type: 'CONCEALED', value: JSON.stringify(value) })) })
    this.writes = []
    this.kept = this.credentials()
    this.before = structuredClone(this.old)
  }

  credentials() {
    return Object.fromEntries([['cloudflare', 'api-token'], ['terraform', 'secret-access-key'], ['tailscale', 'client-secret'],
      ['installer', 'otp'], ['deploy-token', 'password'], ['recovery', 'public-key'], ['backup', 'rclone-config']]
      .map(([title, key]) => [title, readField(this.item(0, title), key)]))
  }
  oldGithub(path) {
    const old = this.old, workflow = /^actions\/workflows\/([\w-]+)\.yml\/runs$/.exec(path)?.[1]
    if (workflow) return { workflow_runs: old.runs.filter(r => r.workflow === workflow) }
    const file = /^actions\/workflows\/([\w-]+\.yml)$/.exec(path)?.[1]
    if (file) return { state: 'active', path: '.github/workflows/' + file }
    switch (path) {
      case '': return { id: 7, full_name: from, owner: { login: 'owner', id: 61 }, permissions: { admin: true }, default_branch: 'main' }
      case 'actions/variables': return listing('variables', values(old.repo))
      case 'actions/permissions': return { enabled: true }
      case 'actions/secrets': return listing('secrets', [])
      case 'actions/oidc/customization/sub': return { use_default: true, use_immutable_subject: false }
      case 'environments': return listing('environments', old.environments.map(name => ({ name })))
      case 'environments/production': return policy
      case 'environments/production/deployment-branch-policies': return listing('branch_policies', [{ name: 'main', type: 'branch' }])
      case 'environments/production/variables': return listing('variables', values(old.env))
      case 'environments/production/secrets': return listing('secrets', Object.entries(old.secrets).map(([name, updated_at]) => ({ name, updated_at })))
      case 'contents/hosts.json': return { type: 'file', encoding: 'base64', content: Buffer.from(old.hosts).toString('base64') }
      default: assert.fail('Unexpected request to the old repository ' + path)
    }
  }
  checkpoint(before) {
    const count = () => this.writes.length + this.jobs.length
    if (count() === before) return
    if (++this.seen === this.drop) throw new Stop('Simulated lost response')
  }
  run(tool, args, opts) {
    const before = this.writes.length + this.jobs.length
    const route = tool === 'gh' && args[args.indexOf('--method') + 2]
    if (route && new RegExp('^repos/' + from + '(?:/|$)').test(route)) {
      assert.equal(args[args.indexOf('--method') + 1], 'GET', 'The old repository must stay untouched')
      checkRequest('github', 'GET', '/' + route)
      return JSON.stringify(this.oldGithub(route.slice(('repos/' + from).length + 1).split('?')[0]))
    }
    const out = super.run(tool, args, opts)
    if (tool === 'op' && args[0] === 'service-account' && args.at(-1) !== '--help') this.issued.set(args[2], out)
    this.checkpoint(before)
    return out
  }
  async request(host, path, opts) {
    const before = this.writes.length + this.jobs.length
    if (host === 'api.github.com') {
      assert.notEqual(opts.bearer, secret, 'The token for the old repository was used for the new one')
      this.accepted = opts.bearer
    }
    const out = await super.request(host, path, opts)
    this.checkpoint(before)
    return out
  }
  ask(message, opts) {
    const pending = /homelab-production-[a-f0-9]{8}/.exec(message)?.[0]
    if (pending) {
      if (message.startsWith('Type the reserved')) delete this.access[this.issued.get(pending)]
      return pending
    }
    return super.ask(message, opts)
  }
  guide(url, message, title) {
    if (title?.startsWith('Retire old')) this.revoked.push(title + ' ' + message)
    super.guide(url, message, title)
  }
  start() { return this.execute('init', this.created ? { repo } : { new: name }) }
}

function moved(p) {
  const state = p.state()
  assert.deepEqual(state.target, { repo, domain })
  assert.deepEqual([state.moved.from, state.moved.done, state.moved.trust], [from, true, undefined])
  const recovery = readField(p.item(1, 'Homelab LAN recovery key'), 'public key')
  assert.deepEqual(p.credentials(), { ...p.kept, recovery }, 'Reusable credentials changed')
  assert.deepEqual(p.old, p.before)
  const token = readField(p.item(0, 'github'), 'actions-token')
  assert.notEqual(token, secret)
  assert.equal(p.accepted, token)
  assert.equal(p.keys.old1, undefined)
  assert.ok(p.keys.other, 'Unrelated Tailscale trust was removed')
  assert.equal(Object.values(p.keys).filter(k => k.keyType === 'federated' && k.subject.includes(name)).length, 1)
  assert.equal(p.vaults.length, 2)
  assert.equal(Object.keys(p.access).length, 1)
  assert.ok(p.revoked.some(text => /service account.*legacy/.test(text)))
  assert.ok(p.revoked.some(text => /GitHub token.*for owner\/homelab\./.test(text)))
}

test('an unfinished combined lab moves to its own repository and reuses everything that is not tied to the old one', async t => {
  const p = new Unfinished(t)
  const result = await p.start()
  assert.equal(result.data.repo, repo)
  moved(p)
  await p.proof()
  const plan = p.output.join('\n') + p.prompts.join('\n')
  assert.equal(p.prompts.filter(text => text.startsWith('Move this lab')).length, 1)
  assert.match(plan, /Move this lab from owner\/homelab to owner\/homelab-config\?/)
  const before = p.snapshot()
  await p.start()
  assert.deepEqual(p.snapshot(), before)
  // The old repository can no longer change this lab, even with an old checkout.
  for (const command of ['credentials status', 'init'])
    await assert.rejects(p.execute(command, { repo: from }), { code: 'vault_in_use', message: /belongs to the lab in owner\/homelab-config/ })
  assert.deepEqual(p.snapshot(), before)
})

test('declining the move creates and changes nothing', async t => {
  const p = new Unfinished(t)
  const before = p.snapshot()
  p.decline = 'Move this lab'
  await assert.rejects(p.start(), /Cancelled. The lab still belongs to owner\/homelab/)
  assert.equal(p.created, false)
  assert.deepEqual(p.snapshot(), before)
  assert.equal(existsSync(join(p.home, '.config/homelab')), false)
})

const used = {
  'deployments are enabled': p => { p.old.repo.LAB_ENABLED = 'true' },
  'LAB_ENABLED is true': p => { p.old.env.LAB_ENABLED = 'true' },
  'first deployment was already requested': (_, state) => { state.activation = { attempt: 'a'.repeat(24) } },
  'credential rotation is unfinished': (_, state) => { state.rotation = { id: 'a'.repeat(32) } },
  'moments ago': (p, state) => { p.listingDelay = 120_000; state.preflight.sent = { deploy: new Date().toISOString() } },
  'lists hosts': p => { p.old.hosts = '{"first":{"generation":1}}' },
  'staging environment': p => { p.old.environments.push('staging') },
  'has not finished yet .*runs/9': p => { p.old.runs.push({ id: 9, workflow: 'preflight', status: 'queued', event: 'workflow_dispatch' }) },
  'Worker is published': p => { p.worker = true },
  'vaults with other names': p => { p.old.env.OP_VAULT = 'elsewhere' },
  'saved tailnet differs': (_, state) => { state.binding.tailnet = 'other.ts.net' },
  'another GitHub account': (_, state) => { state.target.repo = 'someone/homelab' },
}
for (const [reason, edit] of Object.entries(used)) test('a move is refused before anything is created because ' + reason, async t => {
  const p = new Unfinished(t, edit)
  const before = p.snapshot()
  await assert.rejects(p.start(), error => {
    assert.equal(error.code, 'vault_in_use')
    assert.match(error.message, new RegExp(reason))
    return true
  })
  assert.equal(p.created, false)
  assert.deepEqual(p.snapshot(), before)
  // The same rule applies when the new repository already exists.
  Object.assign(p, { created: true, main: 'b'.repeat(40), files: starter().files })
  await assert.rejects(p.start(), { code: 'vault_in_use', message: new RegExp(reason) })
  assert.deepEqual(p.snapshot(), before)
})

test('the lab is checked again after the repository is created', async t => {
  const p = new Unfinished(t)
  const github = p.github.bind(p)
  p.github = (path, method, data) => {
    if (path === '/user/repos' && method === 'POST') p.old.repo.LAB_ENABLED = 'true'
    return github(path, method, data)
  }
  await assert.rejects(p.start(), { code: 'vault_in_use' })
  assert.equal(p.state().target.repo, from)
  assert.deepEqual(p.writes.filter(w => !/\/user\/repos|git\/|actions\/permissions|^PATCH $/.test(w)), [])
  delete p.old.repo.LAB_ENABLED
  // The repository exists, so the resumed command asks for the move again.
  const plan = await p.execute('init', { repo, 'dry-run': true })
  assert.ok(plan.data.gaps.includes('Move the unfinished lab from owner/homelab to ' + repo))
  assert.equal(p.state().target.repo, from)
  await p.start()
  moved(p)
  assert.equal(p.prompts.filter(text => text.startsWith('Move this lab')).length, 2)
})

test('changed Tailscale trust is reported instead of removed', async t => {
  const p = new Unfinished(t)
  p.keys.old1.subject = 'repo:owner/reused:environment:production'
  const warnings = []
  p.warn = text => warnings.push(text)
  await p.start()
  assert.ok(p.keys.old1)
  assert.ok(warnings.some(text => /credential old1 no longer matches .*Setup left it alone/.test(text)))
  assert.equal(p.state().moved.trust, undefined)
})

test('a vault from before setup records never passes its GitHub token to a new repository', async t => {
  const p = new Unfinished(t)
  const id = p.vaults[0].id
  delete p.items[id][p.item(0, 'homelab-setup').id]
  await p.start()
  assert.notEqual(readField(p.item(0, 'github'), 'actions-token'), secret)
  assert.deepEqual(p.state().moved, { token: sha256(secret), done: true })
})

test('a move survives an interruption at every write', { timeout: 180_000 }, async t => {
  const complete = new Unfinished(t)
  await complete.start()
  assert.ok(complete.seen > 20)
  for (let i = 1; i <= complete.seen; i++) {
    const p = new Unfinished(t)
    p.drop = i
    await assert.rejects(p.start(), Error, 'write ' + i)
    assert.equal(p.seen, i)
    const { target } = p.state()
    assert.ok([from, repo].includes(target.repo))
    const now = p.credentials(), created = p.vaults[1] && p.item(1, 'Homelab LAN recovery key')
    assert.ok([p.kept.recovery, created && readField(created, 'public key')].includes(now.recovery), 'after write ' + i)
    assert.deepEqual(now, { ...p.kept, recovery: now.recovery }, 'after write ' + i)
    p.consent = ['vm-backup'].filter(k => p.item(0, k)).length
    try { await p.execute('init', p.files && p.main !== 'a'.repeat(40) ? { repo } : { new: name }) }
    catch (error) { throw new Error('Could not resume after write ' + i + ' ' + p.writes.at(-1), { cause: error }) }
    moved(p)
    await p.proof()
    assert.equal(p.tokens && Object.keys(p.tokens).length, Object.keys(complete.tokens).length, 'tokens after write ' + i)
    assert.equal(Object.keys(p.keys).length, Object.keys(complete.keys).length, 'keys after write ' + i)
    const before = p.snapshot()
    await p.start()
    assert.deepEqual(p.snapshot(), before)
  }
  t.diagnostic('Recovered at ' + complete.seen + ' write boundaries')
})
