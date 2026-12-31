import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from '../dist/commands.mjs'
import { doctor } from '../dist/doctor.mjs'
import { Stop } from '../dist/io.mjs'
import { opAccessError } from '../dist/sessions.mjs'
import { credentials, options } from '../dist/setup/wizard.mjs'
import { readField } from '../dist/vault.mjs'
import { Providers, domain, secret } from './providers.mjs'

const present = () => ['synthetic']
const accounts = { providers: true, 'allow-providers': true }
const preview = { 'dry-run': true, 'allow-providers': true, 'allow-vaults': true }

class Checks extends Providers {
  calls = []
  version = '2.32.0'
  session = { authenticated: true, tokenValid: true, email: secret }
  get interactive() { return !this.json && !this.nonInteractive }

  run(tool, args, opts) {
    const cmd = [tool, ...args].join(' ')
    this.calls.push(cmd)
    if (cmd.endsWith(' --version') || cmd === 'openssl version')
      return (tool === 'op' ? this.version : 'v1.2.3') + '\n' + secret
    if (cmd === 'cf auth whoami') return this.session === null ? secret : JSON.stringify(this.session)
    if (cmd === this.unsupported) return '--unrelated --reveal-all'
    if (this.failures?.includes(tool) && !cmd.endsWith(' --help')) throw new Error(secret)
    return super.run(tool, args, opts)
  }

  get reads() { return this.calls.filter(call => !/ (?:--help|--version|version)$/.test(call)) }
  doctor(args = {}, available = present) { return doctor(this, args, available) }
}

test('local doctor checks 1Password capabilities without sign-in, package managers or version floors', async t => {
  const p = new Checks(t)
  const report = await p.doctor({}, tool => ['lego', 'rclone'].includes(tool) ? undefined : present())
  assert.equal(report.exit, 0)
  assert.ok(p.calls.includes('op user get --help'))
  assert.ok(p.calls.every(cmd => /^(?:(?:git|gh|op) --version|openssl version|op (?:user get|item (?:list|get|create|edit)|vault create|service-account create) --help)$/.test(cmd)))
  assert.ok(p.calls.includes('op vault create --help'))
  assert.ok(p.calls.includes('op service-account create --help'))
  assert.deepEqual(p.reads, [])
  assert.deepEqual(report.data.providers, [])
  assert.equal(report.data.tools.find(t => t.tool === 'op').version, '2.32.0')
  assert.match(report.text, /Account sign-ins were not checked/)
  assert.match(report.data.next, /homelab init/)
  assert.doesNotMatch(JSON.stringify(report), /NEVER_ECHO|upgrade/i)
  assert.equal(p.prompts.length, 0)
  assert.deepEqual(p.writes, [])
})

test('missing tools or unsupported flags identify the exact fix and stop before provider reads', async t => {
  const p = new Checks(t)
  p.version = '99.0.0'
  p.unsupported = 'op item get --help'
  const report = await p.doctor(accounts, tool => ['gh', 'ssh-keygen'].includes(tool) ? undefined : present())
  assert.equal(report.exit, 4)
  assert.equal(report.data.diagnostics.length, 3)
  assert.match(report.text, /op item get supports --reveal/)
  assert.match(report.text, /gh is missing/)
  assert.match(report.text, /ssh-keygen is missing/)
  assert.ok(report.data.diagnostics.every(d => d.effect && d.resolution && d.retry))
  await assert.rejects(p.execute('init', preview), { code: 'prerequisite', exit: 4 })
  assert.deepEqual(p.reads, [])
  assert.deepEqual(p.writes, [])
})

test('an inaccessible tool is distinct from a missing installation, including on the setup plan', async t => {
  const p = new Checks(t)
  const denied = blocked => (tool, inaccessible) => blocked.includes(tool) ? inaccessible() : present()
  const required = denied(['op'])
  const report = await p.doctor(accounts, required)
  assert.equal(report.exit, 4)
  assert.match(report.text, /op is on PATH but inaccessible/)
  assert.doesNotMatch(report.text, /install|missing from PATH/i)
  await assert.rejects(credentials(p, options('init', preview, []), required), /op is on PATH but inaccessible/)
  assert.deepEqual(p.reads, [])
  const optional = denied(['rclone', 'lego'])
  const local = await p.doctor({}, optional)
  assert.equal(local.exit, 0)
  assert.equal(local.data.tools.find(t => t.tool === 'rclone').status, 'optional, inaccessible')
  const result = await credentials(p, options('init', preview, []), optional)
  assert.match(result.text, /rclone is on PATH but inaccessible/)
  assert.deepEqual(result.data.prerequisites, ['rclone'])
  await assert.rejects(credentials(p, options('init', { ...preview, 'dry-run': false }, []), optional),
    /rclone is on PATH but inaccessible/)
  assert.deepEqual(p.writes, [])
})

test('read-only discovery can run without 1Password write features', async t => {
  const p = new Checks(t)
  p.unsupported = 'op vault create --help'
  await assert.rejects(p.execute(), /op vault create supports --description/)
  p.unsupported = 'op item edit --help'
  await assert.rejects(p.execute(), /op item edit supports --reveal and --vault/)
  p.unsupported = 'op service-account create --help'
  await assert.rejects(p.execute(), /--raw and --vault/)
  assert.deepEqual(p.reads, [])
  const plan = await p.execute('init', preview)
  assert.ok(plan.data.gaps.length)
  assert.deepEqual(p.writes, [])
})

test('a preview names tools needed for this plan without requiring them to be installed first', async t => {
  const p = new Checks(t)
  const available = tool => ['rclone', 'openssl', 'lego'].includes(tool) ? undefined : present()
  const run = dry => credentials(p, options('init', { ...preview, staging: true, 'dry-run': dry }, []), available)
  const plan = await run(true)
  assert.deepEqual(plan.data.prerequisites, ['rclone', 'openssl'])
  assert.match(plan.text, /staging certificate chain and matching private key/)
  await assert.rejects(run(false), { code: 'prerequisite', exit: 4 })
  assert.ok(!p.prompts.length)
  assert.deepEqual(p.writes, [])
})

test('provider doctor needs permission and checks only sessions with no account details in the report', async t => {
  const p = new Checks(t)
  p.json = true
  await assert.rejects(p.doctor({ providers: true }), err => {
    assert.equal(err.exit, 3)
    assert.match(err.guidance.effect, /unlock/)
    assert.match(err.guidance.retry, /--allow-providers/)
    return true
  })
  assert.deepEqual(p.reads, [])
  p.json = false
  p.decline = 'account sign-ins'
  await assert.rejects(p.doctor({ providers: true }), { exit: 130 })
  assert.deepEqual(p.reads, [])
  p.decline = ''
  const report = await p.doctor({ providers: true })
  assert.deepEqual(p.reads, ['gh api --hostname github.com -H X-GitHub-Api-Version: 2026-03-10 --method GET /user', 'cf auth whoami',
    'tailscale status --json --peers=false', 'op user get --me --format=json'])
  assert.equal(report.exit, 0)
  assert.ok(report.data.providers.every(p => p.ok))
  assert.doesNotMatch(JSON.stringify(report), /NEVER_ECHO|me@example|owner@lab|lab\.ts\.net/)
  assert.deepEqual(p.writes, [])
})

test('a desktop account without an existing CLI session works in doctor and the first setup preview', async t => {
  const p = new Checks(t)
  assert.throws(() => p.op(['whoami']), /account is not signed in/)
  const report = await p.doctor(accounts)
  assert.equal(report.exit, 0)
  assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json'])
  assert.doesNotMatch(JSON.stringify(report), /me@example|NEVER_ECHO/)
  p.calls = []
  const result = await p.execute('init', preview)
  assert.ok(result.data.gaps.length)
  assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json', 'op vault list --format=json'])
  assert.deepEqual(p.writes, [])
})

test('1Password reports terminal access, desktop disconnect and timeout without exposing stderr or retrying', async t => {
  const message = secret + ' No accounts configured for use with 1Password CLI. ' + secret
  const disabled = opAccessError(message, undefined, 'darwin', 'false')
  assert.match(disabled.guidance.resolution, /OP_BIOMETRIC_UNLOCK_ENABLED=false/)
  assert.doesNotMatch(disabled.guidance.resolution, /Files & Folders|NEVER_ECHO/)
  assert.doesNotMatch(opAccessError(message, undefined, 'win32').guidance.resolution, /macOS/)
  assert.equal(opAccessError(secret), undefined)
  for (const [stderr, code, expected] of [
    [message, undefined, /Files & Folders.*Data shared by 1Password/],
    ['LostConnectionToApp ' + secret, undefined, /lost its connection/],
    [secret, 'ETIMEDOUT', /timed out/],
  ]) {
    const p = new Checks(t)
    const run = p.run.bind(p)
    p.run = (tool, args, opts) => {
      if (tool !== 'op' || args.at(-1) === '--help') return run(tool, args, opts)
      p.calls.push([tool, ...args].join(' '))
      throw opts.failure(stderr, code, 'darwin', 'true')
    }
    const result = await p.doctor(accounts)
    assert.equal(result.exit, 4)
    assert.match(result.text, expected)
    assert.doesNotMatch(JSON.stringify(result), /NEVER_ECHO/)
    assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json'])
    assert.deepEqual(p.writes, [])
  }
})

test('a partially configured lab reports the same terminal issue on its first approved vault list', async t => {
  const p = new Checks(t)
  await p.execute()
  const before = p.snapshot()
  const run = p.run.bind(p)
  p.calls = []
  p.run = (tool, args, opts) => {
    if (tool !== 'op' || args.at(-1) === '--help') return run(tool, args, opts)
    p.calls.push([tool, ...args].join(' '))
    throw opts.failure('No accounts configured for use with 1Password CLI. ' + secret)
  }
  await assert.rejects(p.execute('init', preview), /cannot see an account from this terminal/)
  assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op vault list --format=json'])
  assert.deepEqual(p.snapshot(), before)
})

test('vault errors identify the failed read without echoing private data or retrying', async t => {
  const p = new Checks(t)
  await p.execute()
  const before = p.snapshot()
  const run = p.run.bind(p)
  for (const [operation, invalid, expected] of [
    ['vault list', false, /op vault list failed/],
    ['item list', false, /op item list failed/],
    ['item get', false, /op item get - \(batch\) failed.*could not resolve an item/],
    ['vault list', true, /Invalid JSON response.*op vault list/],
    ['item list', true, /Invalid JSON response.*op item list/],
    ['item get', true, /Invalid JSON response.*op item get - \(batch\)/],
  ]) {
    let failed = false
    p.run = (tool, args, opts) => {
      assert.ok(!failed, 'ran another command after a failed read')
      if (tool !== 'op' || args.at(-1) === '--help' || args.slice(0, 2).join(' ') !== operation)
        return run(tool, args, opts)
      failed = true
      if (invalid) return '{"private":"' + secret
      throw opts.failure('"' + secret + '" is not an item in the "' + domain + '" vault.')
    }
    await assert.rejects(p.execute('init', preview), err => {
      assert.match(err.message, expected)
      assert.doesNotMatch(err.message + JSON.stringify(err), /NEVER_ECHO|example\.test/)
      return true
    })
    assert.ok(failed)
    assert.deepEqual(p.snapshot(), before)
  }
})

test('an incomplete identity or a denied prompt stops before vault access without retrying', async t => {
  for (const response of [undefined, { id: secret }, { email: 'me@example.test' }, { id: secret, email: [secret] }]) {
    const p = new Checks(t)
    p.op = () => {
      if (!response) throw new Error(secret)
      return JSON.stringify(response)
    }
    const report = await p.doctor(accounts)
    assert.equal(report.exit, 4)
    assert.match(report.text, /terminal/)
    assert.doesNotMatch(JSON.stringify(report), /NEVER_ECHO|me@example|op signin/)
    assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json'])
    p.calls = []
    await assert.rejects(p.execute('init', preview), { code: 'provider' })
    assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json'])
    assert.deepEqual(p.writes, [])
  }
})

test('a signed-out Cloudflare response with exit zero gives browser, effect and retry guidance before vault access', async t => {
  const p = new Checks(t)
  for (const session of [{ authenticated: false, error: secret }, { authenticated: true, tokenValid: false }]) {
    p.session = session
    await assert.rejects(p.execute('init', preview), err => {
      assert.match(err.guidance.resolution, /cf auth login/)
      assert.match(err.guidance.effect, /browser.*local Cloudflare session/)
      assert.equal(err.guidance.retry, 'homelab doctor --providers')
      assert.doesNotMatch(JSON.stringify(err), /NEVER_ECHO/)
      return true
    })
  }
  assert.match(p.reads[0], /gh api .*GET \/user$/)
  assert.deepEqual(p.reads.filter(cmd => !cmd.startsWith('gh ')), ['cf auth whoami', 'cf auth whoami'])
  const report = await p.doctor(accounts)
  assert.equal(report.exit, 4)
  assert.match(report.text, /cf auth login/)
  assert.doesNotMatch(JSON.stringify(report), /NEVER_ECHO/)
  assert.deepEqual(p.writes, [])
})

test('a provider outage is not presented as an expired session and failures are collected without raw errors', async t => {
  const p = new Checks(t)
  p.failures = ['op', 'gh', 'tailscale']
  for (const session of [null, { authenticated: true, tokenValid: null }, { error: secret }]) {
    p.session = session
    const report = await p.doctor(accounts)
    assert.equal(report.exit, 4)
    assert.equal(report.data.diagnostics.length, 4)
    assert.match(report.text, /connectivity.*Cloudflare CLI/)
    assert.doesNotMatch(JSON.stringify(report), /NEVER_ECHO|cf auth login/)
  }
  assert.deepEqual(p.writes, [])
})

test('init reuses sign-in diagnostics on failure and never falls back to a vault scan', async t => {
  const p = new Checks(t)
  for (const tool of ['gh', 'tailscale', 'op']) {
    p.failures = [tool]
    await assert.rejects(p.execute('init', preview), err => {
      assert.equal(err.code, 'provider')
      assert.ok(err.guidance.effect && err.guidance.resolution)
      assert.equal(err.guidance.retry, 'homelab doctor --providers')
      assert.doesNotMatch(JSON.stringify(err), /NEVER_ECHO/)
      return true
    })
  }
  assert.ok(!p.reads.some(c => c.startsWith('op vault')))
  assert.deepEqual(p.writes, [])
})

test('status, preview, setup and rotation cannot read accounts or vaults before their respective approvals', async t => {
  const p = new Checks(t)
  p.yes = true
  for (const command of ['credentials status', 'init', 'credentials rotate']) {
    p.calls = []
    p.decline = 'Check GitHub, Cloudflare and Tailscale'
    await assert.rejects(p.execute(command), { exit: 130 })
    assert.deepEqual(p.reads, [])
    p.decline = 'Check 1Password vaults'
    await assert.rejects(p.execute(command, { 'dry-run': true }), { exit: 130 })
    assert.ok(p.reads.includes('cf auth whoami'))
    assert.ok(p.reads.every(cmd => !cmd.startsWith('op ')))
    assert.match(p.output.at(-1), /example\.test vault exists.*managed homelab credentials/)
    assert.match(p.output.at(-1), /recovery vault.*only the public half of its LAN recovery key/)
  }
  assert.deepEqual(p.writes, [])
})

test('one approved batch may combine both reads in JSON mode but cannot authorize setup writes', async t => {
  const p = new Checks(t)
  p.nonInteractive = true
  const first = { staging: true, domain, 'dry-run': true }
  await assert.rejects(p.execute('init', first), err => {
    assert.equal(err.exit, 3)
    assert.match(err.guidance.effect, /production and staging/)
    assert.doesNotMatch(err.guidance.effect, /owner\/homelab/)
    assert.match(err.guidance.retry, /--staging --domain example\.test --dry-run --allow-providers/)
    return true
  })
  assert.deepEqual(p.reads, [])
  await assert.rejects(p.execute('init', { ...first, 'allow-providers': true }), err => {
    assert.equal(err.exit, 3)
    assert.match(err.guidance.effect, /example\.test-staging/)
    assert.match(err.guidance.retry, /--allow-providers --allow-vaults/)
    return true
  })
  assert.ok(p.reads.every(cmd => !cmd.startsWith('op ')))
  p.json = true
  const report = await p.execute('init', { ...first, ...preview })
  assert.ok(report.data.effects.some(e => e.includes('Drive marker')))
  assert.ok(report.data.effects.some(e => e.includes('GitHub credential checks')))
  assert.ok(p.reads.includes('op vault list --format=json'))
  assert.ok(!p.reads.some(c => c.startsWith('op item ')))
  assert.deepEqual(p.prompts, [])
  p.nonInteractive = p.json = false
  p.decline = 'Apply these'
  await assert.rejects(p.execute('init', { ...preview, 'dry-run': false }), { exit: 130 })
  assert.deepEqual(p.writes, [])
})

test('setup opens only its own key in the recovery vault and still requires approval', async t => {
  const p = new Checks(t)
  await p.execute()
  const opened = p.reads.filter(c => c.startsWith('op item get ') && c.includes(p.vaults[1].id))
  assert.deepEqual(opened, [`op item get ${p.item(1, 'Homelab LAN recovery key').id} --vault ${p.vaults[1].id} --format=json`])
  const before = p.snapshot()
  p.calls = []
  p.decline = 'Apply these'
  await assert.rejects(p.execute(), { exit: 130 })
  assert.match(p.output.at(-1), /Everything required for this lab is already in place/)
  assert.ok(!p.reads.some(c => c.startsWith('op user ')))
  assert.equal(p.reads.filter(c => c.startsWith('op item get - ')).length, 1)
  assert.ok(!p.reads.some(c => c.includes(p.vaults[1].id)))
  assert.deepEqual(p.snapshot(), before)
})

test('one batch previews eight existing items, keeps sectioned credentials and edits them in place', async t => {
  const p = new Checks(t)
  p.partialLab()
  const api = structuredClone(p.item(0, 'cloudflare').fields[0])
  const before = p.snapshot()
  p.json = true
  const plan = await p.execute('init', preview)
  assert.deepEqual(p.snapshot(), before)
  assert.equal(p.reads.filter(c => c.startsWith('op item get ')).length, 1)
  assert.equal(Object.keys(p.items[p.vaults[0].id]).length, 8)
  assert.match(plan.text, /1Password vault .*Cloudflare API and tunnel tokens/)
  assert.doesNotMatch(plan.text, /tunnels-token|rclone-config|client-secret/)
  assert.ok(plan.data.gaps.some(g => g.includes('cloudflare/tunnels-token')))
  assert.doesNotMatch(plan.text, /recovery\/public-key|SSH public key|cloudflare\/api-token|NEVER_ECHO/)
  p.json = false
  await p.execute()
  await p.proof()
  assert.equal(readField(p.item(0, 'recovery'), 'public-key'), readField(p.item(1, 'Homelab LAN recovery key'), 'public key'))
  assert.deepEqual(p.item(0, 'cloudflare').fields[0], api)
  await p.rotate(['cloudflare'])
  await p.proof()
  const fields = p.item(0, 'cloudflare').fields.filter(f => f.label === 'api-token')
  assert.equal(fields.length, 1)
  assert.notEqual(fields[0].value, api.value)
  assert.deepEqual({ ...fields[0], value: api.value }, api)
  const done = p.snapshot()
  await p.execute()
  assert.deepEqual(p.snapshot(), done)
})

test('one approved read reports unrelated saved settings together before token exchanges or writes', async t => {
  const p = new Checks(t)
  p.partialLab()
  for (const title of ['installer', 'recovery', 'backup']) p.item(0, title).fields[0].value = secret
  p.item(0, 'terraform').fields.pop()
  p.envs.production.variables.ACME_TERMS = secret
  p.op(['item', 'create', '-', '--vault', p.vaults[0].id], { title: 'vm-backup', category: 'LOGIN',
    fields: [{ label: 'rclone-config', type: 'CONCEALED', value: secret }] })
  const before = p.snapshot()
  p.request = async () => assert.fail('Unexpected token exchange')
  for (const args of [preview, {}]) {
    p.calls = []
    await assert.rejects(p.execute('init', args), error => {
      assert.equal(error.code, 'invalid_settings')
      for (const issue of ['/backup/rclone-config', '/vm-backup/rclone-config', 'installer/otp',
        'recovery/public-key', 'incomplete credential in terraform', 'Let’s Encrypt'])
        assert.ok(error.message.includes(issue), issue)
      assert.doesNotMatch(error.message + JSON.stringify(error.guidance), /NEVER_ECHO/)
      return true
    })
    assert.equal(p.reads.filter(c => c.startsWith('op item get ')).length, 1)
    assert.deepEqual(p.snapshot(), before)
  }
})

test('a Cloudflare token permission refusal explains the consent checkbox before any vault access', async t => {
  const p = new Checks(t)
  const run = p.run.bind(p)
  p.run = (tool, args, opts) => {
    if (tool === 'cf' && args.includes('permission-groups')) {
      assert.equal(opts.failure(secret + ' network timeout'), undefined)
      throw opts.failure(secret + ' 403 Forbidden')
    }
    return run(tool, args, opts)
  }
  await assert.rejects(p.execute('init', preview), error => {
    assert.equal(error.code, 'provider')
    assert.match(error.guidance.resolution, /cf auth login --force.*API Token Provisioning/)
    assert.doesNotMatch(error.message + JSON.stringify(error.guidance), /NEVER_ECHO/)
    return true
  })
  assert.equal(p.reads.some(cmd => cmd.startsWith('op ')), false)
  assert.deepEqual(p.writes, [])
})

test('interactive init offers Cloudflare login only on a known failure and checks again before reading vaults', async t => {
  for (const reason of ['expired', 'permission', 'declined', 'outage', 'still missing']) {
    const p = new Checks(t)
    const run = p.run.bind(p)
    const calls = []
    if (reason === 'expired' || reason === 'declined') p.session.tokenValid = false
    if (reason === 'outage') p.session = null
    if (reason === 'declined') p.decline = 'Sign in to Cloudflare'
    p.terminal = async (tool, args) => {
      assert.equal(p.reads.some(cmd => cmd.startsWith('op ')), false)
      calls.push([tool, ...args])
      p.session.tokenValid = true
      return ''
    }
    p.run = (tool, args, opts) => {
      if (tool === 'cf' && args.includes('permission-groups') &&
          ((reason === 'permission' && !calls.length) || reason === 'still missing')) throw opts.failure('403 Forbidden')
      return run(tool, args, opts)
    }
    if (reason === 'expired' || reason === 'permission') {
      await p.execute()
      assert.deepEqual(calls, [['cf', 'auth', 'login', ...(reason === 'permission' ? ['--force'] : [])]])
    } else {
      await assert.rejects(p.execute(), /Cancelled|verify Cloudflare|API Token Provisioning/)
      assert.equal(calls.length, reason === 'still missing' ? 1 : 0)
      assert.equal(p.reads.some(cmd => cmd.startsWith('op ')), false)
      assert.deepEqual(p.writes, [])
    }
  }
})

test('one read reports all duplicate credential matches without private field data or extra calls', async t => {
  const p = new Checks(t)
  p.partialLab()
  const section = { id: 'x'.repeat(26), label: secret }
  p.item(0, 'recovery').fields.push({ label: 'public-key', section, value: secret })
  p.item(0, 'terraform').fields.push({ id: 'access-key-id', label: secret, section, value: secret })
  p.item(0, 'github').fields.push(...Array(2).fill({ label: secret, section, value: secret }))
  const before = p.snapshot()
  for (const args of [preview, {}]) {
    p.calls = []
    await assert.rejects(p.execute('init', args), error => {
      assert.equal(error.code, 'ambiguous_field')
      assert.match(error.message, /production\/recovery\/public-key/)
      assert.match(error.message, /production\/terraform\/access-key-id/)
      assert.match(error.guidance.resolution, /label or ID/)
      assert.doesNotMatch(error.message + JSON.stringify(error.guidance), /NEVER_ECHO|xxxx|github/)
      return true
    })
    assert.equal(p.reads.filter(c => c.startsWith('op item get ')).length, 1)
    assert.deepEqual(p.snapshot(), before)
  }
})

test('mistaken production or staging bindings never enumerate recovery items', async t => {
  const p = new Checks(t)
  await p.execute('init', { staging: true })
  const recovery = p.vaults[1]
  for (const [target, key] of [['production', 'OP_VAULT'], ['staging', 'STAGING_VAULT']]) {
    p.calls = []
    const variables = p.envs[target].variables
    const previous = variables[key]
    variables[key] = recovery.name
    await assert.rejects(p.execute('init', { staging: true, ...preview }), /distinct vaults/)
    assert.ok(!p.reads.some(c => c.includes(recovery.id)))
    variables[key] = previous
  }
})

test('approval switches cannot be applied to unrelated commands or override tools-only mode', () => {
  for (const args of [['doctor', '--tools-only', '--providers'], ['doctor', '--allow-providers'],
    ['doctor', '--providers', '--allow-vaults'], ['init', '--yes'], ['health', '--allow-providers']])
    assert.throws(() => parse(args), { exit: 2 })
})

test('init previews and enables only the named disabled workflows with approval and verifies the results', async t => {
  const p = new Checks(t)
  const request = p.github.bind(p)
  const disabled = new Map([['preflight', 'disabled_fork'], ['deploy', 'disabled_manually'], ['power', 'disabled_manually']])
  const enabled = []
  let blocked = true
  p.github = (path, method, data) => {
    const hit = /^actions\/workflows\/([\w-]+)\.yml(\/enable)?$/.exec(path)
    if (!hit || !disabled.has(hit[1])) return request(path, method, data)
    if (hit[2]) {
      assert.equal(method, 'PUT')
      enabled.push(hit[1])
      if (!blocked || hit[1] !== 'preflight') disabled.delete(hit[1])
      return {}
    }
    return { path: '.github/workflows/' + hit[1] + '.yml', state: disabled.get(hit[1]) }
  }
  const plan = await p.execute('init', preview)
  assert.match(plan.text, /deploy\.yml, preflight\.yml/)
  assert.doesNotMatch(plan.text, /power\.yml/)
  p.decline = 'Apply these changes'
  await assert.rejects(p.execute(), { exit: 130 })
  assert.deepEqual(enabled, [])
  p.decline = undefined
  await assert.rejects(p.execute(), /preflight\.yml/)
  assert.deepEqual(enabled, ['deploy', 'preflight'])
  assert.equal(p.vaults.length, 0)
  assert.equal(p.jobs.length, 0)
  blocked = false
  await p.execute()
  assert.deepEqual(enabled, ['deploy', 'preflight', 'preflight'])
  assert.deepEqual(Array.from(disabled.keys()), ['power'])
  assert.equal(p.repoVars.LAB_ENABLED, undefined)
})

test('init offers one GitHub browser sign-in only after a confirmed sign-in error and rechecks ownership', async t => {
  for (const scenario of ['missing', 'expired', 'declined', 'outage', 'unresolved', 'preview']) {
    const p = new Checks(t)
    const calls = []
    const run = p.run.bind(p)
    if (scenario === 'declined') p.decline = 'GitHub sign-in'
    p.run = (tool, args, options) => {
      if (tool === 'gh' && args.at(-1) === '/user' && (!calls.length || scenario === 'unresolved')) {
        const message = scenario === 'outage' ? 'Connection refused' : scenario === 'expired' ?
          'gh: Bad credentials (HTTP 401)' : 'To get started with GitHub CLI, please run: gh auth login'
        throw options.failure(message) ?? new Error(message)
      }
      return run(tool, args, options)
    }
    p.terminal = async (tool, args) => {
      assert.ok(!p.reads.some(cmd => cmd.startsWith('op ')))
      calls.push([tool, ...args])
    }
    if (['missing', 'expired'].includes(scenario)) {
      await p.execute()
      assert.deepEqual(calls, [['gh', 'auth', 'login', '--hostname', 'github.com', '--web', '--skip-ssh-key']])
      assert.ok(p.reads.some(cmd => cmd.endsWith('GET /user')))
    } else {
      await assert.rejects(p.execute('init', scenario === 'preview' ? preview : {}), /Cancelled|GitHub/)
      assert.equal(calls.length, scenario === 'unresolved' ? 1 : 0)
      assert.deepEqual(p.writes, [])
      assert.ok(!p.reads.some(cmd => cmd.startsWith('op ')))
    }
  }
})
