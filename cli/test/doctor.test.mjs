import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parse } from '../dist/commands.mjs'
import { doctor } from '../dist/doctor.mjs'
import { IO, Stop } from '../dist/io.mjs'
import { opAccessError } from '../dist/sessions.mjs'
import { credentials, options } from '../dist/setup/wizard.mjs'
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
  assert.ok(p.calls.every(cmd => /^(?:(?:git|gh|op) --version|openssl version|op (?:user get|item (?:list|get|create|edit)|service-account create) --help)$/.test(cmd)))
  assert.ok(p.calls.includes('op service-account create --help'))
  assert.deepEqual(p.reads, [])
  assert.deepEqual(report.data.providers, [])
  assert.equal(report.data.tools.find(t => t.tool === 'op').version, '2.32.0')
  assert.match(report.text, /Provider sign-ins unchecked/)
  assert.match(report.data.next, /owner/)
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
  p.decline = 'provider checks'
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

test('without an exported session --no-unlock stops locally before any approval or provider read', async t => {
  const p = new Checks(t)
  p.hasManualSession = () => false
  const strict = { 'no-unlock': true }
  const report = await p.doctor({ providers: true, ...strict })
  assert.equal(report.exit, 4)
  assert.match(report.text, /No manual 1Password CLI session/)
  assert.deepEqual(report.data.providers, [])
  for (const command of ['init', 'credentials status', 'credentials rotate'])
    await assert.rejects(p.execute(command, strict), { code: 'input_required', exit: 3 })
  assert.deepEqual(p.prompts, [])
  assert.deepEqual(p.reads, [])
  assert.deepEqual(p.writes, [])
})

test('session-only checks preserve the choice through approval and provider errors', async t => {
  for (const command of ['doctor --providers', 'init', 'credentials status', 'credentials rotate routine']) {
    assert.equal(parse([...command.split(' '), '--no-unlock']).args['no-unlock'], true)
  }
  assert.throws(() => parse(['doctor', '--no-unlock']), /--providers/)
  assert.throws(() => parse(['init', '--no-unlock=secret']))
  const p = new Checks(t)
  p.json = true
  const strict = { 'no-unlock': true }
  await assert.rejects(p.doctor({ providers: true, ...strict }), err => {
    assert.match(err.guidance.retry, /--no-unlock --allow-providers --json/)
    assert.match(err.guidance.effect, /Desktop unlock is disabled/)
    return true
  })
  assert.deepEqual(p.reads, [])
  p.failures = ['op', 'gh']
  const report = await p.doctor({ ...accounts, ...strict })
  assert.equal(report.exit, 4)
  assert.ok(report.data.diagnostics.every(d => d.retry === 'homelab doctor --providers --no-unlock'))
  assert.match(report.text, /Cannot verify the manual 1Password CLI session.*expiry/)
  assert.doesNotMatch(report.text, /No manual 1Password CLI session/)
  assert.doesNotMatch(JSON.stringify(report), /NEVER_ECHO|me@example|op signin/)
  assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json'])
  p.failures = ['op']
  p.calls = []
  await assert.rejects(p.execute('init', { ...preview, ...strict }), /manual 1Password CLI session/)
  assert.deepEqual(p.reads.filter(c => c.startsWith('op ')), ['op user get --me --format=json'])
  assert.deepEqual(p.writes, [])
  p.failures = []
  const success = await p.doctor({ ...accounts, ...strict })
  assert.match(success.data.next, /homelab init --no-unlock/)
  const ordinary = await p.doctor(accounts)
  assert.equal(p.noUnlock, false)
  assert.doesNotMatch(ordinary.data.next, /--no-unlock/)
})

test('only owner op calls can inherit a manual session and desktop settings never change globally', t => {
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { OP_SESSION: secret, OP_SESSION_test: secret, OP_SERVICE_ACCOUNT_TOKEN: 'unrelated',
    OP_BIOMETRIC_UNLOCK_ENABLED: 'true', op_biometric_unlock_enabled: 'true' }
  const io = new IO()
  assert.equal(io.hasManualSession(), true)
  assert.equal(io.commandEnv('op').OP_BIOMETRIC_UNLOCK_ENABLED, 'true')
  io.noUnlock = true
  const owner = io.commandEnv('op')
  assert.equal(owner.OP_BIOMETRIC_UNLOCK_ENABLED, 'false')
  assert.equal(owner.op_biometric_unlock_enabled, undefined)
  assert.equal(owner.OP_SESSION, secret)
  assert.equal(owner.OP_SESSION_test, secret)
  assert.equal(owner.OP_SERVICE_ACCOUNT_TOKEN, undefined)
  for (const tool of ['gh', 'cf', 'git', 'tailscale', 'ssh-keygen', 'rclone', 'openssl', 'lego']) {
    assert.doesNotMatch(JSON.stringify(io.commandEnv(tool)), /OP_SESSION|OP_SERVICE_ACCOUNT/i)
  }
  for (const noUnlock of [false, true]) {
    io.noUnlock = noUnlock
    const service = io.commandEnv('op', { env: { OP_SERVICE_ACCOUNT_TOKEN: 'scoped' } })
    assert.equal(service.OP_BIOMETRIC_UNLOCK_ENABLED, 'false')
    assert.equal(service.OP_SERVICE_ACCOUNT_TOKEN, 'scoped')
    assert.doesNotMatch(JSON.stringify(service), /OP_SESSION/i)
  }
  assert.equal(process.env.OP_BIOMETRIC_UNLOCK_ENABLED, 'true')
  delete process.env.OP_SESSION
  assert.equal(io.hasManualSession(), true)
  process.env.OP_SESSION_test = ''
  assert.equal(io.hasManualSession(), false)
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
      assert.match(err.guidance.effect, /browser.*local session/)
      assert.equal(err.guidance.retry, 'homelab doctor --providers')
      assert.doesNotMatch(JSON.stringify(err), /NEVER_ECHO/)
      return true
    })
  }
  assert.deepEqual(p.reads, ['cf auth whoami', 'cf auth whoami'])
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
    p.decline = 'provider checks'
    await assert.rejects(p.execute(command), { exit: 130 })
    assert.deepEqual(p.reads, [])
    p.decline = 'lab vault checks'
    await assert.rejects(p.execute(command, { 'dry-run': true }), { exit: 130 })
    assert.ok(p.reads.includes('cf auth whoami'))
    assert.ok(p.reads.every(cmd => !cmd.startsWith('op ')))
    assert.match(p.output.at(-1), /example\.test.*managed lab items/)
    assert.match(p.output.at(-1), /recovery vault identity only/)
  }
  assert.deepEqual(p.writes, [])
})

test('one approved batch may combine both reads in JSON mode but cannot authorize setup writes', async t => {
  const p = new Checks(t)
  p.nonInteractive = true
  const first = { staging: true, domain, 'dry-run': true }
  await assert.rejects(p.execute('init', first), err => {
    assert.equal(err.exit, 3)
    assert.match(err.guidance.effect, /owner\/homelab.*production and staging/)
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

test('first setup and reconciliation never list recovery items and still require approval', async t => {
  const p = new Checks(t)
  await p.execute()
  assert.ok(!p.reads.some(c => c.startsWith('op item ') && c.includes(p.vaults[1].id)))
  const before = p.snapshot()
  p.calls = []
  p.decline = 'Apply these'
  await assert.rejects(p.execute(), { exit: 130 })
  assert.match(p.output.at(-1), /Required entries present/)
  assert.ok(!p.reads.some(c => c.startsWith('op user ')))
  assert.equal(p.reads.filter(c => c.startsWith('op item get - ')).length, 1)
  assert.ok(!p.reads.some(c => c.includes(p.vaults[1].id)))
  assert.deepEqual(p.snapshot(), before)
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
