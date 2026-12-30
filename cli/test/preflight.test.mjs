import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parse } from 'yaml'
import { Providers, withPreflight } from './providers.mjs'

async function lab(t) {
  const p = new Providers(t)
  await p.execute()
  p.home = realpathSync(mkdtempSync(join(tmpdir(), 'test-home-')))
  t.after(() => rmSync(p.home, { recursive: true }))
  mkdirSync(join(p.home, '.ssh'))
  const key = join(p.home, '.ssh/key')
  writeFileSync(key + '.pub', 'ssh-ed25519 AAAA')
  writeFileSync(key, 'test fixture')
  p.openSSH = async args => {
    assert.deepEqual(args, ['-y', '-f', key])
    p.local = true
    return 'ssh-ed25519 AAAA synthetic'
  }
  withPreflight(p)
  return p
}

test('preflight runs five owner checks on one revision, leaves production off and resumes without repeats', async t => {
  const p = await lab(t)
  const before = p.snapshot()
  const preview = await p.execute('preflight', { 'dry-run': true })
  assert.match(preview.text, /trial.example.test/)
  assert.equal(preview.data.host, 'first')
  assert.match(preview.text, /first \(generation 1\)/)
  assert.deepEqual(p.snapshot(), before)
  assert.ok(!p.local)
  const result = await p.execute('preflight')
  assert.equal(result.data.verified, true)
  assert.equal(result.data.revision, p.sha)
  assert.equal(Object.keys(result.data.runs).length, 5)
  assert.equal(p.local, true)
  assert.equal(p.jobs.at(-2).inputs.live_test, 'true')
  assert.equal(p.jobs.at(-1).inputs.drive, 'true')
  assert.equal(p.jobs.at(-1).inputs.native, 'true')
  assert.deepEqual(p.repoVars, { LAB_DOMAIN: 'example.test' })
  const done = p.snapshot()
  await p.execute('preflight')
  assert.deepEqual(p.snapshot(), done)
  p.sha = '2'.repeat(40)
  await p.execute('preflight')
  assert.equal(p.jobs.filter(j => j.head_sha === p.sha).length, 5)
})

test('preflight checks the first host on main before using quotas or prompting for a private key', async t => {
  const p = await lab(t)
  const before = p.snapshot()
  const original = p.github.bind(p)
  for (const hosts of [{}, { a: { generation: 1, replace_generation: 1 } }, { a: { generation: 2 } },
    { a: { generation: 1 }, b: { generation: 1 } }]) {
    p.github = (path, ...args) => path === 'contents/hosts.json' ?
      { type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(hosts)).toString('base64') } : original(path, ...args)
    await assert.rejects(p.execute('preflight'), Object.keys(hosts).length ? /exactly one new host/ : /homelab host add NAME/)
    assert.deepEqual(p.snapshot(), before)
    assert.ok(!p.local)
  }
})

test('preflight refuses incomplete setup, cancelled consent, wrong private key and enabled production before writes', async t => {
  const fresh = new Providers(t)
  await assert.rejects(fresh.execute('preflight'), /Finish homelab init/)
  assert.equal(fresh.writes.length, 0)
  const p = await lab(t)
  const before = p.snapshot()
  p.decline = 'access on both devices'
  await assert.rejects(p.execute('preflight'), /Cancelled/)
  assert.ok(!p.local)
  p.decline = undefined
  p.openSSH = async () => 'ssh-ed25519 BBBB'
  await assert.rejects(p.execute('preflight'), /does not match/)
  assert.deepEqual(p.snapshot(), before)
  p.active()
  await assert.rejects(p.execute('preflight'), /already enabled/)
})

test('the preflight and activation receipts match job names and titles in the published workflows', async t => {
  const p = await lab(t)
  await p.execute('preflight')
  await p.execute('activate')
  const runs = p.jobs.filter(j => j.head_sha)
  assert.equal(runs.length, 6)
  for (const run of runs) {
    const spec = parse(readFileSync(new URL('../../' + run.path, import.meta.url), 'utf8'))
    const field = run.inputs.activate_revision ? 'reason' : 'receipt'
    assert.ok(Object.hasOwn(spec.on.workflow_dispatch.inputs, field))
    const title = run.display_title.slice(0, -run.inputs[field].length).trimEnd()
    const template = spec['run-name']
    assert.ok(template.includes("format('" + title + " {0}', inputs." + field + ")") ||
      template === title + ' ${{ inputs.' + field + ' }}', run.path + ' run-name')
    const jobs = Object.entries(spec.jobs).map(([key, job]) =>
      (job.name ?? key).replace('${{ matrix.pass }}', 'deploy'))
    for (const { name } of p.github('actions/runs/' + run.id + '/jobs').jobs)
      assert.ok(jobs.includes(name), run.path + ' lacks ' + name)
  }
})

test('a lost live dispatch response is reconciled and a mismatched revision is refused', async t => {
  const p = await lab(t)
  p.lostReply = 'deploy.yml'
  await assert.rejects(p.execute('preflight'), /Dispatch unconfirmed[\s\S]*deploy\.yml[\s\S]*lost response/)
  const deployment = p.jobs.at(-1)
  deployment.head_sha = 'f'.repeat(40)
  await assert.rejects(p.execute('preflight'), /different revision/)
  deployment.head_sha = p.sha
  await p.execute('preflight')
  assert.equal(p.jobs.filter(j => j.inputs.live_test).length, 1)
})

test('a newer rehearsal supersedes an interrupted deployment only after the old run and closed Worker are checked', async t => {
  const p = await lab(t)
  await p.execute('preflight')
  p.lostReply = 'deploy.yml'
  await assert.rejects(p.execute('activate'), /Dispatch unconfirmed/)
  const old = p.jobs.at(-1)
  p.lostReply = undefined
  p.sha = 'a'.repeat(40)
  await p.execute('preflight')
  old.status = 'in_progress'
  await assert.rejects(p.execute('activate'), /previous first deployment/)
  old.status = 'completed'
  p.gate.open = true
  await assert.rejects(p.execute('activate'), /closed gate/)
  p.gate.open = false
  p.decline = 'Publish the service'
  await assert.rejects(p.execute('activate'), { exit: 130 })
  assert.equal(p.state().activation.revision, old.head_sha)
  assert.equal(p.repoVars.LAB_ENABLED, undefined)
  p.decline = undefined
  await p.execute('activate')
  assert.equal(p.state().activation.revision, p.sha)
  assert.notEqual(p.jobs.at(-1).inputs.reason, old.inputs.reason)
  assert.equal(p.repoVars.LAB_ENABLED, 'true')
})

test('activation detects changed GitHub settings at confirmation and immediately before enabling', async t => {
  for (const after of [false, true]) {
    const p = await lab(t)
    await p.execute('preflight')
    const change = () => { p.envs.production.secrets.OP_SERVICE_ACCOUNT_TOKEN += '2' }
    const confirm = p.confirm.bind(p), request = p.request.bind(p)
    p.confirm = async (...args) => {
      await confirm(...args)
      if (!after && args[0].startsWith('Publish the service')) change()
    }
    p.request = async (...args) => {
      if (after && args[1] === '/hosts') change()
      return request(...args)
    }
    await assert.rejects(p.execute('activate'), /GitHub settings or main changed/)
    assert.equal(p.repoVars.LAB_ENABLED, undefined)
    assert.equal(p.jobs.filter(j => j.inputs.activate_revision).length, after ? 1 : 0)
  }
})

test('a resumed generated recovery key still requires a passphrase before any vault write', async t => {
  const p = new Providers(t)
  p.home = realpathSync(mkdtempSync(join(tmpdir(), 'test-resume-key-')))
  t.after(() => rmSync(p.home, { recursive: true }))
  const dir = join(p.home, '.ssh/homelab-recovery-fixture')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, 'id_ed25519')
  writeFileSync(path, 'test private key')
  writeFileSync(path + '.pub', 'ssh-ed25519 AAAA')
  let unprotected = true
  p.unlocksWithoutPassphrase = async file => { assert.equal(file, path); return unprotected }
  p.openSSH = async args => {
    assert.equal(args.at(-1), path)
    if (args[0] === '-p') { unprotected = false; return '' }
    assert.equal(args[0], '-y')
    return 'ssh-ed25519 AAAA test'
  }
  p.decline = 'Use OpenSSH to protect'
  await assert.rejects(p.execute(), { exit: 130 })
  assert.ok(unprotected)
  assert.deepEqual(p.writes, [])
  p.decline = undefined
  await p.execute()
  assert.ok(!unprotected)
})

test('activation verifies the same five checks and a pending host before enabling future deployments', async t => {
  const p = await lab(t)
  await assert.rejects(p.execute('activate'), /Run homelab preflight/)
  p.repoVars.LAB_ENABLED = 'false'
  await p.execute('preflight')
  const before = p.snapshot()
  assert.match((await p.execute('activate', { 'dry-run': true })).text, /enroll.example.test/)
  p.decline = 'Publish the service'
  await assert.rejects(p.execute('activate'), /Cancelled/)
  assert.deepEqual(p.snapshot(), before)
  p.decline = undefined
  p.skip = 'drive'
  await assert.rejects(p.execute('activate'), /Required jobs did not pass: drive/)
  assert.deepEqual(p.snapshot(), before)
  p.skip = undefined
  p.envs.production.secrets.OP_SERVICE_ACCOUNT_TOKEN += '1'
  await assert.rejects(p.execute('activate'), /Run homelab preflight/)
  p.envs.production.secrets.OP_SERVICE_ACCOUNT_TOKEN = p.envs.production.secrets.OP_SERVICE_ACCOUNT_TOKEN.slice(0, -1)
  const outcome = await p.execute('activate')
  assert.equal(outcome.data.enabled, true)
  assert.equal(outcome.data.open, false)
  assert.equal(p.jobs.at(-1).inputs.activate_revision, p.sha)
  assert.equal(p.repoVars.LAB_ENABLED, 'true')
  assert.equal(p.state().activation.completed, true)
  const done = p.snapshot()
  await p.execute('activate')
  assert.deepEqual(p.snapshot(), done)
  // Later hosts and a new revision no longer match the first-install checks.
  const gate = structuredClone(p.gate)
  p.gate = { ...gate, open: true, hosts: [{ ...gate.hosts[0], state: 'verified', recorded: 1 }, { name: 'second', generation: 1, state: 'pending' }] }
  const again = await p.execute('activate')
  assert.equal(again.data.alreadyActive, true)
  assert.match(again.text, /already active[\s\S]*first  verified[\s\S]*second  pending/)
  assert.deepEqual(p.snapshot(), done)
  p.gate = gate
  p.repoVars.LAB_ENABLED = 'false'
  await assert.rejects(p.execute('activate'), /disabled after activation/)
  assert.equal(p.repoVars.LAB_ENABLED, 'false')
})

test('activation can lose a reply and retry gate checks without publishing twice or opening enrollment', async t => {
  const p = await lab(t)
  await p.execute('preflight')
  p.lostReply = 'deploy.yml'
  await assert.rejects(p.execute('activate'), /Dispatch unconfirmed/)
  assert.equal(p.repoVars.LAB_ENABLED, undefined)
  p.lostReply = undefined
  const good = structuredClone(p.gate)
  for (const change of [{ open: true }, { locked: true }, { hosts: [] }, { hosts: [good.hosts[0], good.hosts[0]] },
    { hosts: [{ ...good.hosts[0], recorded: 1 }] }, { domain: 'other.test' }]) {
    p.gate = { ...good, ...change }
    await assert.rejects(p.execute('activate'), /closed gate/)
    assert.equal(p.repoVars.LAB_ENABLED, undefined)
  }
  p.gate = good
  p.publishedSha = 'f'.repeat(40)
  await assert.rejects(p.execute('activate'), /deployed revision/)
  p.publishedSha = p.sha
  p.registered = { old: { generation: 2 } }
  await assert.rejects(p.execute('activate'), /enrollment records/)
  assert.equal(p.repoVars.LAB_ENABLED, undefined)
  p.registered = {}
  await p.execute('activate')
  assert.equal(p.repoVars.LAB_ENABLED, 'true')
  assert.equal(p.jobs.filter(j => j.inputs.activate_revision).length, 1)
})

test('a lost activation reply with a delayed run listing resumes the original run', { timeout: 60000 }, async t => {
  const p = await lab(t)
  await p.execute('preflight')
  p.lostReply = 'deploy.yml'
  await assert.rejects(p.execute('activate'), /Dispatch unconfirmed/)
  p.lostReply = undefined
  const original = p.jobs.at(-1)
  const github = p.github
  let misses = 1
  p.github = (path, method, data) => {
    const result = github(path, method, data)
    if (path.startsWith('actions/workflows/deploy.yml/runs') && misses > 0 &&
        result.workflow_runs.includes(original)) {
      misses--
      return { workflow_runs: result.workflow_runs.filter(run => run !== original) }
    }
    return result
  }
  // The preflight lookup reads this listing first and hides nothing it needs.
  misses = 2
  await p.execute('activate')
  assert.equal(p.jobs.filter(j => j.inputs.activate_revision).length, 1)
  assert.equal(p.repoVars.LAB_ENABLED, 'true')
})

test('activation sends again when GitHub never received the first request, and follows the earliest of duplicates', async t => {
  const p = await lab(t)
  await p.execute('preflight')
  p.lostReply = 'deploy.yml'
  await assert.rejects(p.execute('activate'), /Dispatch unconfirmed/)
  p.lostReply = undefined
  const lost = p.jobs.at(-1)
  p.jobs.push({ ...lost, id: lost.id + 1, conclusion: 'failure' })
  await p.execute('activate')
  assert.equal(p.jobs.filter(j => j.inputs.activate_revision).length, 2)

  const q = await lab(t)
  await q.execute('preflight')
  q.lostReply = 'deploy.yml'
  await assert.rejects(q.execute('activate'), /Dispatch unconfirmed/)
  q.lostReply = undefined
  q.jobs.pop()
  q.worker = false
  const field = q.item(0, 'homelab-setup').fields.find(f => f.label === 'receipts')
  const state = JSON.parse(field.value)
  assert.ok(state.activation.sent, 'the request is recorded before it is sent')
  state.activation.sent = new Date(Date.now() - 600000).toISOString()
  field.value = JSON.stringify(state)
  await q.execute('activate')
  assert.equal(q.jobs.filter(j => j.inputs.activate_revision).length, 1)
})

test('a failed first deployment leaves pushes disabled and a retry needs fresh consent', async t => {
  const p = await lab(t)
  await p.execute('preflight')
  p.failDeploy = true
  await assert.rejects(p.execute('activate'), /workflow did not pass/)
  const first = p.jobs.at(-1)
  p.failDeploy = false
  p.decline = 'Publish the service'
  await assert.rejects(p.execute('activate'), /Cancelled/)
  assert.equal(p.repoVars.LAB_ENABLED, undefined)
  assert.equal(p.jobs.at(-1), first)
  p.decline = undefined
  await p.execute('activate')
  assert.notEqual(first.inputs.reason, p.jobs.at(-1).inputs.reason)
  assert.equal(p.repoVars.LAB_ENABLED, 'true')
})

test('first deployment refuses drift, a previous Worker and multiple or replacement hosts', async t => {
  const p = await lab(t)
  await p.execute('preflight')
  const writes = p.writes.length
  p.worker = true
  await assert.rejects(p.execute('activate'), /Worker already exists/)
  p.worker = false
  const original = p.github.bind(p)
  for (const hosts of [{}, { a: { generation: 2 } }, { a: { generation: 1 }, b: { generation: 1 } }]) {
    p.github = (path, ...args) => path === 'contents/hosts.json' ?
      { type: 'file', encoding: 'base64', content: Buffer.from(JSON.stringify(hosts)).toString('base64') } : original(path, ...args)
    await assert.rejects(p.execute('activate'), /exactly one new host/)
  }
  p.github = original
  p.sha = '2'.repeat(40)
  await assert.rejects(p.execute('activate'), /Run homelab preflight/)
  assert.equal(p.writes.length, writes)
  assert.equal(p.repoVars.LAB_ENABLED, undefined)
})

test('only an exact dedicated legacy tunnel can be adopted, and its ID is saved once after consent', async t => {
  const p = await lab(t)
  const id = 'abcde012-1234-5678-9abc-123456789012'
  const host = 'trial.example.test'
  p.records.push({ type: 'CNAME', name: host, content: id + '.cfargotunnel.com', proxied: true })
  p.trialConfig = { tunnel_id: id, config: { ingress: [
    { hostname: host, path: '.*', service: 'http://127.0.0.1:8080', originRequest: {} }, { service: 'http_status:404' },
  ], 'warp-routing': { enabled: false } } }
  const count = p.writes.length
  await assert.rejects(p.execute('preflight'), /other settings or routes/)
  p.trialConfig.config.ingress[0].path = '^/$'
  const preview = await p.execute('preflight', { 'dry-run': true })
  assert.ok(preview.text.includes('Adopt the existing trial tunnel ' + id))
  assert.equal(p.writes.length, count)
  p.decline = 'access on both devices'
  await assert.rejects(p.execute('preflight'), /Cancelled/)
  assert.equal(p.writes.length, count)
  p.decline = undefined
  await p.execute('preflight')
  assert.deepEqual(JSON.parse(p.envs.production.variables.CLOUDFLARE_TUNNEL_IDS), { trial: id })
  const done = p.snapshot()
  await p.execute('preflight')
  assert.deepEqual(p.snapshot(), done)
})

test('a skipped ISO job blocks live work, retries from its parent and keeps earlier checks', async t => {
  const p = await lab(t)
  p.skip = 'iso'
  await assert.rejects(p.execute('preflight'), /Required jobs did not pass: iso/)
  assert.equal(p.jobs.at(-1).path, '.github/workflows/enrollment.yml')
  p.skip = undefined
  await p.execute('preflight')
  assert.equal(p.jobs.filter(j => j.head_sha && j.inputs.ticket).length, 1)
  assert.equal(p.jobs.filter(j => j.inputs.check_recovery).length, 2)
  assert.equal(p.jobs.filter(j => j.inputs.live_test).length, 1)
})
