import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Stop } from '../dist/io.mjs'
import { parse } from '../dist/commands.mjs'
import { Providers, domain, pair } from './providers.mjs'

// Interrupt after a provider has committed a write, before the wizard gets
// its answer. Count the inert GitHub token check too, which creates a run.
class Interrupted extends Providers {
  writesSeen = 0
  ownerCalls = 0
  serviceCalls = 0
  pastExpiry = 0
  issued = new Map()

  checkpoint(writes, jobs) {
    if (this.writes.length === writes && this.jobs.length === jobs) return
    if (++this.writesSeen !== this.drop) return
    this.lostCheck = this.jobs.length !== jobs && this.jobs.at(-1).conclusion === 'skipped'
    throw new Stop('Simulated lost response')
  }
  run(tool, args, opts) {
    if (this.expired) this.pastExpiry++
    if (tool === 'op' && args.at(-1) !== '--help') {
      assert.ok(!['signin', 'whoami'].includes(args[0]))
      if (this.strict) {
        assert.equal(this.noUnlock, true)
        const env = this.commandEnv('op', { isolated: true, env: { OP_BIOMETRIC_UNLOCK_ENABLED: 'true', ...opts?.env } })
        assert.equal(env.OP_BIOMETRIC_UNLOCK_ENABLED, 'false')
      }
      if (opts?.env?.OP_SERVICE_ACCOUNT_TOKEN) this.serviceCalls++
      else if (++this.ownerCalls === this.expire) {
        this.expired = true
        this.lostCheck = this.jobs.some(j => j.conclusion === 'skipped') && !this.item(0, 'github')
        throw new Stop(opts?.reason ?? 'Manual session expired')
      }
    }
    const writes = this.writes.length, jobs = this.jobs.length
    const result = super.run(tool, args, opts)
    if (tool === 'op' && args[0] === 'service-account' && args.at(-1) !== '--help') this.issued.set(args[2], result)
    this.checkpoint(writes, jobs)
    return result
  }
  async request(...args) {
    if (this.expired) this.pastExpiry++
    const writes = this.writes.length, jobs = this.jobs.length
    const result = await super.request(...args)
    this.checkpoint(writes, jobs)
    return result
  }
  async expireBefore(i, run) {
    this.expire = i
    let failure
    await assert.rejects(run(this), error => {
      assert.match(error.message, /manual 1Password CLI session|Desktop unlock remains disabled|Check your manual session|Final rotation receipt unconfirmed/)
      failure = error
      return true
    })
    assert.equal(this.ownerCalls, i)
    assert.equal(this.pastExpiry, 0, 'continued after expiry at owner call ' + i)
    this.expired = false
    return failure
  }
  async ask(message, hidden) {
    const pending = message.match(/homelab-(?:production|staging)-[a-f0-9]{8}/)?.[0]
    if (pending && message.startsWith('Type the reserved account name')) {
      // Model the owner's manual cleanup, never automatic revocation.
      if (!this.ownerReviewed) return 'no'
      delete this.access[this.issued.get(pending)]
      return pending
    }
    if (pending && message.includes('GitHub secret changed')) return this.ownerReviewed ? pending : 'no'
    return super.ask(message, hidden)
  }
}

for (const mode of ['new', 'partial', 'with staging']) {
  for (const strict of [false, true]) {
    const fault = strict ? 'manual session expiry before each owner op call' : 'every setup write'
    test('resume after ' + fault + ', then run unchanged — ' + mode, { timeout: 120000 }, t => rehearse(t, mode, strict))
  }
}

async function rehearse(t, mode, strict) {
  const staging = mode === 'with staging'
  const reference = new Providers(t)
  const cert = staging && pair(reference.cwd, 'backup.staging.' + domain)
  const fixture = () => {
    const p = new Interrupted(t)
    p.strict = strict
    if (mode === 'partial') {
      p.op(['vault', 'create', domain])
      p.envs.production = {
        policy: { deployment_branch_policy: { custom_branch_policies: true, protected_branches: false } },
        rules: [{ name: 'main', type: 'branch' }], variables: {}, secrets: { OP_SERVICE_ACCOUNT_TOKEN: 'legacy' },
      }
    }
    const choose = p.file.bind(p)
    p.file = message => message.includes('Desktop client') ? choose(message) :
      message.includes('full chain') ? cert.chain : cert.key
    return p
  }
  const run = p => p.execute('init', { staging, 'no-unlock': strict })
  const complete = fixture()
  await run(complete)
  const count = strict ? complete.ownerCalls : complete.writesSeen
  assert.ok(count > 0)
  if (strict) {
    assert.equal(complete.serviceCalls, staging ? 2 : 1)
    assert.ok(count <= (staging ? 140 : 100), 'Review the owner call budget')
  }
  for (let i = 1; i <= count; i++) {
    const p = fixture()
    if (strict) {
      await p.expireBefore(i, run)
    } else {
      p.drop = i
      await assert.rejects(run(p), /Simulated lost response|Dispatch unconfirmed/)
      assert.equal(p.writesSeen, i)
    }
    // On renewed consent select the same project for the unfinished grant.
    p.consent = ['vm-backup', 'backup'].filter(k => p.vaults.length && p.item(0, k)).length
    if (p.vaults.length && p.item(0, 'homelab-setup') &&
      ['production', 'staging'].some(name => p.state()['account-' + name]?.pending)) {
      const prior = p.writes.length
      await assert.rejects(run(p), /Reservation retained|Handoff remains pending/)
      assert.equal(p.writes.length, prior)
      p.ownerReviewed = true
    }
    await run(p)
    await p.proof()
    if (staging) await p.proof('staging')
    for (const k of ['vaults', 'tokens', 'keys', 'access', 'services', 'records', 'buckets'])
      assert.equal(Object.keys(p[k]).length, Object.keys(complete[k]).length, k + ' after write ' + i)
    assert.equal(p.jobs.length, complete.jobs.length + Number(!!p.lostCheck))
    assert.equal(p.jobs.filter(j => j.conclusion === 'success').length, staging ? 2 : 1)
    const before = p.snapshot()
    await run(p)
    assert.deepEqual(p.snapshot(), before)
  }
  t.diagnostic('Recovered at ' + count + (strict ? ' owner operations' : ' write boundaries'))
}

test('renewing the session mid-rotation never leaves duplicate Cloudflare or Tailscale grants', { timeout: 120000 }, async t => {
  const strict = { 'no-unlock': true }
  const fixture = async () => {
    const p = new Interrupted(t)
    p.strict = true
    await p.execute('init', strict)
    p.ownerCalls = 0
    return p
  }
  const rotate = p => p.rotate(['cloudflare', 'tailscale'], strict)
  const complete = await fixture()
  await rotate(complete)
  assert.ok(complete.ownerCalls > 0)
  const finalSave = new Set()
  for (let i = 1; i <= complete.ownerCalls; i++) {
    const p = await fixture()
    const oldTokens = Object.keys(p.tokens)
    const failure = await p.expireBefore(i, rotate)
    if (p.jobs.length < complete.jobs.length) {
      assert.ok(oldTokens.every(id => Object.hasOwn(p.tokens, id)), 'retired a grant before verification')
    }
    if (failure.code === 'unconfirmed') {
      const finished = !!p.state().last
      finalSave.add(finished)
      const before = p.snapshot()
      const { name, args, parts } = parse(failure.guidance.retry.split(' ').slice(1))
      assert.equal(args['no-unlock'], true)
      assert.match(args.resume, /^[a-f0-9]{32}$/)
      assert.notEqual(args.resume, (p.state().last ?? p.state().rotation).id)
      const result = await p.execute(name, args, parts)
      if (finished) {
        assert.equal(result.data.alreadyFinished, true)
        assert.deepEqual(p.snapshot(), before)
      }
    } else if (p.state().rotation) {
      const status = await p.execute('credentials status', strict)
      const { name, args, parts } = parse(status.data.resume.split(' ').slice(1))
      assert.match(args.resume, /^[a-f0-9]{32}$/)
      assert.ok(!JSON.stringify(status).includes(p.state().rotation.id))
      await p.execute(name, args, parts)
    } else {
      // The request itself never made it to the vault.
      assert.equal(p.state().last, undefined)
      await rotate(p)
    }
    await p.proof()
    assert.equal(p.jobs.length, complete.jobs.length)
    assert.equal(p.state().rotation, undefined)
    assert.ok(oldTokens.every(id => !Object.hasOwn(p.tokens, id)))
    for (const k of ['tokens', 'keys', 'access'])
      assert.equal(Object.keys(p[k]).length, Object.keys(complete[k]).length, k + ' after expiry at ' + i)
  }
  assert.deepEqual(finalSave, new Set([true, false]))
  t.diagnostic('Recovered at ' + complete.ownerCalls + ' owner operations during rotation')
})

test('a stale, mismatched or malformed resume command cannot initiate a new rotation', async t => {
  const p = new Providers(t)
  await p.execute()
  const original = p.snapshot()
  await assert.rejects(p.rotate([], { resume: '0'.repeat(32) }), /No matching rotation/)
  assert.throws(() => p.rotate([], { resume: 'other --yes' }), { exit: 2 })
  assert.throws(() => p.rotate(['access'], { resume: '0'.repeat(32) }), { exit: 2 })
  assert.deepEqual(p.snapshot(), original)
  p.failCheck = true
  await assert.rejects(p.rotate(['access']), /did not pass/)
  const status = await p.execute('credentials status')
  const { resume } = parse(status.data.resume.split(' ').slice(1)).args
  assert.ok(!JSON.stringify(status).includes(p.state().rotation.id))
  p.failCheck = false
  await p.rotate([], { resume })
  const after = p.snapshot()
  assert.equal((await p.rotate([], { resume })).data.alreadyFinished, true)
  assert.deepEqual(p.snapshot(), after)
  p.failCheck = true
  await assert.rejects(p.rotate(['cloudflare']), /did not pass/)
  const interrupted = p.snapshot()
  await assert.rejects(p.rotate([], { resume }), /No matching rotation/)
  assert.deepEqual(p.snapshot(), interrupted)
})
