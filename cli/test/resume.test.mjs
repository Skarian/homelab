import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Stop } from '../dist/io.mjs'
import { Providers, domain, pair } from './providers.mjs'

// Interrupt after a provider has committed a write, before the wizard gets
// its answer. Count the inert GitHub token check too, which creates a run.
class Interrupted extends Providers {
  writesSeen = 0
  issued = new Map()

  checkpoint(writes, jobs) {
    if (this.writes.length === writes && this.jobs.length === jobs) return
    if (++this.writesSeen !== this.drop) return
    this.lostCheck = this.jobs.length !== jobs && this.jobs.at(-1).conclusion === 'skipped'
    throw new Stop('Simulated lost response')
  }
  run(tool, args, opts) {
    const writes = this.writes.length, jobs = this.jobs.length
    const result = super.run(tool, args, opts)
    if (tool === 'op' && args[0] === 'service-account' && args.at(-1) !== '--help') this.issued.set(args[2], result)
    this.checkpoint(writes, jobs)
    return result
  }
  async request(...args) {
    const writes = this.writes.length, jobs = this.jobs.length
    const result = await super.request(...args)
    this.checkpoint(writes, jobs)
    return result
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
  test('resume after every setup write, then run unchanged — ' + mode, { timeout: 120000 }, async t => {
    const staging = mode === 'with staging'
    const reference = new Providers(t)
    const cert = staging && pair(reference.cwd, 'backup.staging.' + domain)
    const fixture = () => {
      const p = new Interrupted(t)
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
    const run = p => p.execute('init', { staging })
    const complete = fixture()
    await run(complete)
    const count = complete.writesSeen
    assert.ok(count > 0)
    for (let i = 1; i <= count; i++) {
      const p = fixture()
      p.drop = i
      await assert.rejects(run(p), /Simulated lost response|Dispatch unconfirmed/)
      assert.equal(p.writesSeen, i)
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
    t.diagnostic('Recovered at ' + count + ' write boundaries')
  })
}
