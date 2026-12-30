import assert from 'node:assert/strict'
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { GitHub, subjectPrefix } from '../dist/github.mjs'
import { remembered, remember, selection } from '../dist/repository.mjs'
import { connect } from '../dist/setup/connect.mjs'
import { starter } from '../dist/setup/create.mjs'
import { addHost } from '../dist/setup/host.mjs'
import { withPreflight } from './providers.mjs'
import { Standalone } from './rehearsal/github.mjs'

const ready = () => ['synthetic']
const name = 'homelab-config'
const repo = 'owner/' + name
const first = 'b'.repeat(40)
const immutable = 'repo:owner@61/homelab-config@172'

test('from home, set up a public standalone lab, recheck it and propose its first host without Git', async t => {
  const p = new Standalone(t)
  p.scope = 'repo'
  p.branch = 'master'
  p.actions = false
  const result = await p.execute()
  assert.equal(result.data.repo, repo)
  assert.equal(result.data.verified, true)
  assert.ok(result.text.includes('homelab host add NAME --repo ' + repo))
  assert.equal(p.branch, 'main')
  assert.ok(p.calls.indexOf('scope') < p.calls.indexOf('POST /user/repos'))
  assert.equal(p.calls.filter(v => v === 'PUT actions/permissions').length, 1)
  assert.deepEqual(p.files, starter().files)
  assert.deepEqual(remembered(p), { repo, id: 172 })
  assert.equal(remembered(p, true), undefined)
  assert.equal(Object.values(p.keys).filter(k => k.subject === immutable + ':environment:production').length, 1)
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(p.home, '.config/homelab/repository.json')))).sort(), ['id', 'repo'])
  const before = p.snapshot()
  await p.execute()
  assert.deepEqual(p.snapshot(), before)
  assert.equal(p.calls.filter(v => v === 'POST /user/repos').length, 1)
  const host = await addHost(p, 'kitchen', {})
  assert.equal(host.data.url, 'https://github.com/' + repo + '/pull/3')
  assert.ok(host.text.includes('homelab preflight --repo ' + repo))
  assert.deepEqual(p.inventory, { kitchen: { generation: 1 } })
  assert.equal(p.main, first)
})

test('one-off setup, host proposal, preflight and activation consistently target the chosen lab', async t => {
  const p = new Standalone(t)
  remember(p, 'owner/other-lab', 404)
  p.created = true
  p.files = starter().files
  p.main = first
  const result = await p.execute('init', { repo })
  assert.ok(result.text.includes('homelab host add NAME --repo ' + repo))
  assert.ok(result.text.includes('homelab preflight --repo ' + repo))
  const host = await addHost(p, 'first', { repo })
  assert.ok(host.text.includes('homelab preflight --repo ' + repo))
  writeFileSync(join(p.home, '.ssh/key'), 'fixture')
  p.openSSH = async () => 'ssh-ed25519 AAAA synthetic'
  withPreflight(p)
  const check = await p.execute('preflight', { repo })
  assert.ok(check.text.includes('homelab activate --repo ' + repo))
  assert.equal(Object.keys(check.data.runs).length, 5)
  const active = await p.execute('activate', { repo })
  assert.ok(active.text.includes('homelab enrollment open --repo ' + repo))
  assert.equal(active.data.open, false)
  const unchanged = p.snapshot()
  await p.execute('activate', { repo })
  assert.deepEqual(p.snapshot(), unchanged)
  assert.deepEqual(remembered(p), { repo: 'owner/other-lab', id: 404 })
})

test('a new-lab preview and a cancelled creation stop before any mutations or vault access', async t => {
  const p = new Standalone(t)
  const result = await p.execute('init', { new: name, 'dry-run': true })
  assert.equal(result.data.repo, repo)
  assert.equal(result.data.revision, starter().revision)
  p.decline = 'Create public GitHub'
  await assert.rejects(p.execute('init', { new: name }), /Cancelled/)
  assert.deepEqual(p.calls.filter(s => !s.startsWith('GET ')), [])
  assert.ok(!p.requestLog.includes('op'))
  assert.equal(existsSync(join(p.home, '.config/homelab')), false)
})

test('a vault that belongs to another lab is refused before a repository exists', async t => {
  for (const saved of [false, true]) {
    const p = new Standalone(t)
    if (saved) remember(p, 'owner/other-lab', 404)
    const id = 'v'.repeat(26)
    p.vaults.push({ id, name: 'example.test' })
    p.items[id] = {}
    p.op(['item', 'create', '-', '--vault', id], { title: 'homelab-setup', category: 'LOGIN', fields: [
      { id: 'receipts', label: 'receipts', type: 'CONCEALED', value: JSON.stringify({ target: { repo: 'owner/homelab', domain: 'example.test' } }) }] })
    p.writes = []
    await assert.rejects(p.execute('init', { new: name }), error => {
      assert.equal(error.code, 'vault_in_use')
      assert.match(error.message, /belongs to the lab in owner\/homelab/)
      assert.equal(error.guidance.retry, 'homelab init --repo owner/homelab')
      return true
    })
    assert.equal(p.created, false)
    assert.deepEqual(p.writes, [])
    assert.deepEqual(p.calls.filter(s => !s.startsWith('GET ')), [])
    assert.deepEqual(remembered(p), saved ? { repo: 'owner/other-lab', id: 404 } : undefined)
    assert.equal(remembered(p, true), undefined)
  }
})

test('a new lab asks for each account and vault approval once', async t => {
  const p = new Standalone(t)
  await p.execute('init', { new: name })
  const asked = p.prompts.filter(text => /^Check |Cloudflare domain/.test(text))
  assert.equal(new Set(asked).size, asked.length, asked.join('\n'))
})

test('missing workflow scope, a name collision and changed Git contents refuse to overwrite', async t => {
  const p = new Standalone(t)
  p.denied = true
  p.scope = 'repo'
  await assert.rejects(p.execute('init', { new: name }), /workflow permission/)
  assert.equal(p.created, false)
  p.created = true
  await assert.rejects(p.execute('init', { new: name }), /already exists/)
  p.created = false
  p.scope = 'workflow'
  p.readme = 'owner data'
  await assert.rejects(p.execute('init', { new: name }), /contents .* changed/)
  assert.equal(p.calls.includes('POST git/trees'), false)
  p.readme = undefined
  p.race = true
  await assert.rejects(p.execute('init', { new: name }), /contents .* changed/)
  assert.equal(p.calls.includes('PATCH git/refs/heads/main'), false)
  assert.equal(remembered(p), undefined)
})

test('recover a lost creation reply only with confirmation and evidence that the repo is new', async t => {
  for (const scenario of ['old', 'decline', 'accept']) {
    const p = new Standalone(t)
    p.interrupt = 'create'
    if (scenario === 'old') p.createdAt = '2000-01-01T00:00:00Z'
    if (scenario === 'decline') p.decline = 'Finish preparing'
    const request = p.execute('init', { new: name })
    if (scenario === 'accept') {
      await request
      assert.equal(remembered(p).id, 172)
      assert.deepEqual(p.files, starter().files)
    } else {
      await assert.rejects(request, /before its GitHub ID could be saved/)
      assert.equal(p.calls.includes('POST git/trees'), false)
      assert.equal(remembered(p, true), undefined)
    }
    assert.equal(p.prompts.some(msg => msg.startsWith('Finish preparing')), scenario !== 'old')
    assert.equal(p.calls.filter(s => s === 'POST /user/repos').length, 1)
  }
})

for (const interrupt of ['seed', 'reply']) test('resume after lost ' + interrupt + ' without repeating a published write', async t => {
  const p = new Standalone(t)
  p.interrupt = interrupt
  await assert.rejects(p.execute('init', { new: name }), /Interrupted before seed|Lost reply/)
  assert.deepEqual(remembered(p, true), { repo, id: 172 })
  p.repoId = 395
  await assert.rejects(p.execute('init', { new: name }), /remembers/)
  await assert.rejects(p.execute('init', { new: name.toUpperCase() }), /remembers/)
  p.repoId = 172
  p.interrupt = undefined
  await p.execute('init', { new: name.toUpperCase() })
  assert.equal(p.calls.filter(s => s === 'POST /user/repos').length, 1)
  assert.equal(p.calls.filter(s => s === 'PATCH git/refs/heads/main').length, 1)
  assert.equal(remembered(p).repo, repo)
})

test('linking a finished lab still honours options that ask for a change', async t => {
  const p = new Standalone(t)
  await p.execute('init', { new: name })
  const choose = p.choose.bind(p)
  p.choose = (message, choices) => {
    const existing = choices.find(c => c.value === 'existing' || c.value === repo)
    return existing ? existing.value : choose(message, choices)
  }
  const link = args => {
    rmSync(join(p.home, '.config/homelab/repository.json'), { force: true })
    return p.execute('init', args)
  }
  const linked = await link({})
  assert.equal(linked.data.verified, undefined)
  assert.equal(p.envs.staging, undefined)
  await assert.rejects(link({ domain: 'other.example' }), /LAB_DOMAIN|domain/)
  assert.equal((await link({ staging: true })).data.verified, true)
  assert.ok(p.envs.staging)
})

test('a second computer connects through GitHub alone, including preview, ID verification and explicit overrides', async t => {
  const p = new Standalone(t)
  p.created = true
  const plan = await connect(p, repo, { 'dry-run': true }, ready)
  assert.equal(plan.data.remembered, false)
  assert.equal(remembered(p), undefined)
  const linked = await connect(p, undefined, {}, ready)
  assert.equal(linked.data.remembered, true)
  assert.deepEqual([...new Set(p.requestLog)], ['gh'])
  assert.deepEqual((await selection(p)), { repo, id: 172 })
  assert.deepEqual(await selection(p, repo.toUpperCase()), { repo, id: 172 })
  assert.equal((await selection(p, 'other/lab')).repo, 'other/lab')
  assert.equal((await selection(p)).repo, repo)
  assert.equal(p.calls.some(s => !s.startsWith('GET ')), false)
  p.repoId++
  await assert.rejects(addHost(p, 'second', { 'dry-run': true }), /remembers/)
  await assert.rejects(addHost(p, 'second', { 'dry-run': true, repo }), /remembers/)
  await assert.rejects(new GitHub(p, await selection(p)).api('actions/variables'), /remembers/)
  assert.equal(p.calls.at(-1), 'GET ')
})

test('GitHub legacy and immutable subjects bind the repo and fail closed on ambiguous policies', () => {
  const subject = policy => subjectPrefix(repo, 61, 172, policy)
  assert.equal(subject({ use_default: true, use_immutable_subject: true }), immutable)
  assert.equal(subject({ use_default: true, use_immutable_subject: false }), 'repo:' + repo)
  assert.equal(subject({ use_default: false, include_claim_keys: ['repo', 'context'], sub_claim_prefix: immutable }), immutable)
  assert.throws(() => subject({ use_default: true }), /OIDC subject/)
  assert.throws(() => subject({ use_default: true, use_immutable_subject: true, sub_claim_prefix: 'repo:' + repo }), /OIDC subject/)
})

test('unexpected OIDC claims stop setup before Tailscale issuance', async t => {
  const p = new Standalone(t)
  remember(p, repo, 172)
  p.policyOverride = { use_default: true, use_immutable_subject: true, sub_claim_prefix: immutable + '0' }
  await assert.rejects(p.execute(), /OIDC subject/)
  assert.deepEqual(p.writes, [])
  p.policyOverride = { use_default: false, use_immutable_subject: true, include_claim_keys: ['repo', 'actor'] }
  await assert.rejects(p.execute(), /OIDC subject/)
  assert.deepEqual(p.writes, [])
})
