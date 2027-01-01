import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Stop } from '../dist/io.mjs'
import { parse } from '../dist/commands.mjs'
import { Providers, domain, pair } from './providers.mjs'

// Interrupt after a provider has committed a write, before the wizard gets
// its answer. Count the inert GitHub token check too, which creates a run.
class Interrupted extends Providers {
  listingDelay = 0
  writesSeen = 0
  ownerCalls = 0
  serviceCalls = 0
  pastDenial = 0
  issued = new Map()

  checkpoint(writes, jobs) {
    if (this.writes.length === writes && this.jobs.length === jobs) return
    if (++this.writesSeen !== this.drop) return
    this.lostCheck = this.jobs.length !== jobs && this.jobs.at(-1).conclusion === 'skipped'
    throw new Stop('Simulated lost response')
  }
  run(tool, args, opts) {
    if (this.denied) this.pastDenial++
    if (tool === 'op' && args.at(-1) !== '--help') {
      assert.ok(!['signin', 'whoami'].includes(args[0]))
      if (opts?.env?.OP_SERVICE_ACCOUNT_TOKEN) this.serviceCalls++
      else if (++this.ownerCalls === this.deny) {
        this.denied = true
        this.lostCheck = this.jobs.some(j => j.conclusion === 'skipped') && !this.item(0, 'github')
        throw new Stop(opts?.reason ?? '1Password authorization declined')
      }
    }
    const writes = this.writes.length, jobs = this.jobs.length
    const result = super.run(tool, args, opts)
    if (tool === 'op' && args[0] === 'service-account' && args.at(-1) !== '--help') this.issued.set(args[2], result)
    this.checkpoint(writes, jobs)
    return result
  }
  async request(...args) {
    if (this.denied) this.pastDenial++
    const writes = this.writes.length, jobs = this.jobs.length
    const result = await super.request(...args)
    this.checkpoint(writes, jobs)
    return result
  }
  async denyAt(i, run) {
    this.deny = i
    let failure
    await assert.rejects(run(this), error => {
      assert.match(error.message, /Could not verify your 1Password sign-in|1Password op (?:item|vault) .+ failed\.|Could not read the LAN recovery public key|Check permission to create 1Password service accounts|Could not confirm the final rotation record/)
      failure = error
      return true
    })
    assert.equal(this.ownerCalls, i)
    assert.equal(this.pastDenial, 0, 'continued after denial at owner call ' + i)
    this.denied = false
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
  for (const denyAccess of [false, true]) {
    const fault = denyAccess ? 'denied authorization at each owner op call' : 'every setup write'
    test('resume after ' + fault + ', then run unchanged — ' + mode, { timeout: 120000 }, t => rehearse(t, mode, denyAccess))
  }
}

async function rehearse(t, mode, denyAccess) {
  const staging = mode === 'with staging'
  const reference = new Providers(t)
  const cert = staging && pair(reference.cwd, 'backup.staging.' + domain)
  const fixture = () => {
    const p = new Interrupted(t)
    if (mode === 'partial') p.partialLab()
    const choose = p.file.bind(p)
    p.file = message => message.includes('Desktop client') ? choose(message) :
      message.includes('full chain') ? cert.chain : cert.key
    return p
  }
  const run = p => p.execute('init', { staging })
  const complete = fixture()
  await run(complete)
  const count = denyAccess ? complete.ownerCalls : complete.writesSeen
  assert.ok(count > 0)
  if (denyAccess) {
    assert.equal(complete.serviceCalls, staging ? 2 : 1)
    assert.ok(count <= (staging ? 145 : 105), 'Review the owner call budget. Made ' + count)
  }
  for (let i = 1; i <= count; i++) {
    const p = fixture()
    if (denyAccess) {
      await p.denyAt(i, run)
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
    // A token saved before its test run was confirmed is tested again.
    const retested = p.vaults.length && p.item(0, 'github')?.fields.some(f => f.label === 'homelab-test' && f.value === 'pending')
    await run(p)
    await p.proof()
    if (staging) await p.proof('staging')
    for (const k of ['vaults', 'tokens', 'keys', 'access', 'services', 'records', 'buckets'])
      assert.equal(Object.keys(p[k]).length, Object.keys(complete[k]).length, k + ' after write ' + i)
    assert.equal(p.jobs.length, complete.jobs.length + Number(!!p.lostCheck || !!retested))
    assert.equal(p.jobs.filter(j => j.conclusion === 'success').length, staging ? 2 : 1)
    const before = p.snapshot()
    await run(p)
    assert.deepEqual(p.snapshot(), before)
  }
  t.diagnostic('Recovered at ' + count + (denyAccess ? ' owner operations' : ' write boundaries'))
}

test('resuming after denied authorization never leaves duplicate Cloudflare or Tailscale grants', { timeout: 120000 }, async t => {
  const fixture = async () => {
    const p = new Interrupted(t)
    await p.execute()
    p.ownerCalls = 0
    return p
  }
  const rotate = p => p.rotate(['cloudflare', 'tailscale'])
  const complete = await fixture()
  await rotate(complete)
  assert.ok(complete.ownerCalls > 0)
  const finalSave = new Set()
  for (let i = 1; i <= complete.ownerCalls; i++) {
    const p = await fixture()
    const oldTokens = Object.keys(p.tokens)
    const failure = await p.denyAt(i, rotate)
    if (p.jobs.length < complete.jobs.length) {
      assert.ok(oldTokens.every(id => Object.hasOwn(p.tokens, id)), 'retired a grant before verification')
    }
    if (failure.code === 'unconfirmed') {
      const finished = !!p.state().last
      finalSave.add(finished)
      const before = p.snapshot()
      const { name, args, parts } = parse(failure.guidance.retry.split(' ').slice(1))
      assert.match(args.resume, /^[a-f0-9]{32}$/)
      assert.notEqual(args.resume, (p.state().last ?? p.state().rotation).id)
      const result = await p.execute(name, args, parts)
      if (finished) {
        assert.equal(result.data.alreadyFinished, true)
        assert.deepEqual(p.snapshot(), before)
      }
    } else if (p.state().rotation) {
      const status = await p.execute('credentials status')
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
      assert.equal(Object.keys(p[k]).length, Object.keys(complete[k]).length, k + ' after denial at ' + i)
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
