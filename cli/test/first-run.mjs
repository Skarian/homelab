// Explicit CI smoke test. The regular suite never needs provider software.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { PassThrough, Writable } from 'node:stream'
import { Worker } from 'node:worker_threads'
import { doctor } from '../dist/doctor.mjs'
import { childEnv, executable, IO } from '../dist/io.mjs'
import { verifyKey } from '../dist/setup/access.mjs'
import { readField } from '../dist/vault.mjs'
import { production } from '../dist/setup/proof.mjs'
import { Providers } from './providers.mjs'

function emptyProfile(cwd) {
  const dir = join(cwd, 'empty profile')
  mkdirSync(dir, { mode: 0o700 })
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir,
    LOCALAPPDATA: dir, APPDATA: dir, XDG_CONFIG_HOME: dir, OP_CONFIG_DIR: dir,
    OP_BIOMETRIC_UNLOCK_ENABLED: 'false', OP_CACHE: 'false', NO_COLOR: '1',
  }
}

test('real op with a clean profile stops doctor and preview without a vault request', async t => {
  const lab = new Providers(t)
  const env = emptyProfile(lab.cwd)
  const dir = env.HOME
  const real = new IO()
  real.cwd = dir
  const op = (args, opts) => real.run('op', args, { ...opts, env, isolated: true })
  if (process.env.TEST_OP_VERSION) assert.equal(await op(['--version']), process.env.TEST_OP_VERSION)
  const reads = []
  const fake = lab.run.bind(lab)
  lab.run = (tool, args, opts) => {
    if (tool !== 'op') return args[0] === '--version' || args[0] === 'version' ? '1.0.0' : fake(tool, args, opts)
    if (!['--version', '--help'].includes(args.at(-1))) {
      reads.push(args)
      assert.deepEqual(args, ['user', 'get', '--me', '--format=json'])
    }
    return op(args, opts)
  }
  const report = await doctor(lab, { providers: true, 'allow-providers': true },
    tool => tool === 'op' ? executable(tool) : ['fixture'])
  assert.equal(report.exit, 4)
  assert.deepEqual(report.data.providers.filter(p => !p.ok), [{ tool: 'op', ok: false }])
  assert.match(report.text, /cannot see an account from this terminal/)
  assert.match(report.text, /No accounts configured for use with 1Password CLI/i)
  assert.ok(!report.text.includes(dir))
  assert.ok(!JSON.stringify(report.data).includes(dir.replaceAll('\\', '/')))
  assert.ok(!JSON.stringify(report.data).includes(JSON.stringify(dir).slice(1, -1)))
  assert.equal(reads.length, 1)
  await assert.rejects(lab.execute('init', { 'dry-run': true }), /cannot see an account from this terminal/)
  assert.equal(reads.length, 2)
  assert.deepEqual(lab.writes, [])
})

for (const state of ['partial', 'newly generated']) {
  test('real op previews the ' + state + ' vault in one batch and resolves deployment references',
    t => checkVault(t, state))
}

async function checkVault(t, state) {
  const lab = new Providers(t)
  if (state === 'partial') lab.partialLab()
  else {
    writeFileSync(join(lab.cwd, '.ssh/key.pub'), 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEB\n')
    await lab.execute()
  }
  const { id } = lab.vaults[0]
  const rows = Object.values(lab.items[id])
  assert.equal(rows.length, state === 'partial' ? 8 : Object.keys(production).length + 1)
  const before = lab.snapshot()
  // A separate event loop serves the synchronous CLI. Connect supports item get,
  // so supply the list locally and exercise the actual batch request and parser.
  const server = new Worker(new URL('./connect.mjs', import.meta.url), { workerData: rows, env: {} })
  t.after(() => server.terminate())
  const [port] = await once(server, 'message')
  const env = { ...emptyProfile(lab.cwd), OP_CONNECT_HOST: 'http://127.0.0.1:' + port, OP_CONNECT_TOKEN: 'fixture' }
  const real = new IO()
  real.cwd = env.HOME
  let reads = 0
  const fake = lab.run.bind(lab)
  lab.run = (tool, args, opts) => {
    if (tool === 'ssh-keygen') {
      assert.deepEqual(args, ['-lf', '-'])
      return real.run(tool, args, opts)
    }
    if (tool !== 'op' || args[1] === 'list' || args.at(-1) === '--help') return fake(tool, args, opts)
    assert.deepEqual(args, ['item', 'get', '-', '--vault', id, '--reveal', '--format=json'])
    assert.equal(++reads, 1)
    // Compare with the original transport using only the synthetic profile.
    const [bin] = executable('op')
    const direct = spawnSync(bin, args, { cwd: real.cwd, env, input: JSON.stringify(opts.data), timeout: 10000 })
    t.diagnostic('Direct Node stdin control exit status: ' + direct.status)
    return real.run(tool, args, { ...opts, isolated: true, env, timeout: 10 })
  }
  lab.json = true
  const preview = await lab.execute('init', { 'dry-run': true, 'allow-providers': true, 'allow-vaults': true })
  assert.equal(reads, 1)
  assert.deepEqual(lab.snapshot(), before)
  if (state !== 'partial') assert.deepEqual(preview.data.gaps, [])
  assert.doesNotMatch(preview.text, /recovery\/public-key|SSH public key|NEVER_ECHO/)
  // Deployment uses references without a section. Confirm op resolves both
  // unnamed and named sections the same way as the owner's batch reader.
  const missing = new Set(preview.data.gaps.join(' ').split(/[\s,]+/))
  for (const row of rows) for (const label of production[row.title] ?? []) {
    const value = readField(row, label)
    if (!value) continue
    assert.ok(!missing.has(row.title + '/' + label), row.title + '/' + label)
    const ref = 'op://' + id + '/' + row.id + '/' + label + (label === 'otp' ? '?attribute=value' : '')
    assert.equal(await real.run('op', ['read', ref], { isolated: true, env, timeout: 10 }), value.trim())
  }
}

test('real OpenSSH accepts the setup stdin format and rejects a malformed public key', async () => {
  const io = new IO()
  const log = []
  io.log = line => log.push(line)
  const blob = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 1)])
  await verifyKey(io, 'ssh-ed25519 ' + blob.toString('base64') + ' test')
  assert.match(log[0], /^LAN recovery fingerprint SHA256:/)
  await assert.rejects(verifyKey(io, 'ssh-ed25519 AAAA test'), /Invalid LAN recovery public key/)
})

test('the terminal hides credentials, accepts quoted paths and stops on Ctrl+C', { timeout: 15000 }, async t => {
  // Use the real readline and file selection paths, with a simulated TTY
  // and provider replies. No browser or live provider should be reachable.
  const lab = new Providers(t)
  const dir = mkdtempSync(join(tmpdir(), 'homelab client files '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const input = new PassThrough()
  let screen = ''
  const output = new Writable({ write(chunk, encoding, done) { screen += chunk.toString(); done() } })
  input.isTTY = output.isTTY = true
  input.setRawMode = () => {}
  output.columns = 140
  const reply = lab.ask.bind(lab)
  const privateAnswers = []
  let interrupt = false
  const send = (...keys) => {
    let i = 0
    const next = () => {
      if (i >= keys.length) return
      setTimeout(() => { input.write(keys[i++]); next() }, 10)
    }
    next()
  }
  lab.ask = async (message, hiddenOrOpts) => {
    const hidden = typeof hiddenOrOpts === 'boolean' ? hiddenOrOpts : !!hiddenOrOpts?.hidden
    let answer
    if (interrupt) answer = '\x03'
    else if (message.includes('Desktop client')) {
      const path = join(dir, 'Desktop client.json')
      const client_id = [111, 222][lab.consent++] + '-abc.apps.googleusercontent.com'
      writeFileSync(path, JSON.stringify({ installed: { client_id, client_secret: 'NEVER_ECHO' } }))
      answer = '"' + path + '"'
    } else {
      answer = await reply(message, hiddenOrOpts)
      if (hidden) privateAnswers.push(answer)
    }
    send(answer === '\x03' ? '\x03' : answer, ...(answer === '\x03' ? [] : ['\r']))
    return IO.prototype.ask.call(lab, message, hiddenOrOpts)
  }
  lab.confirm = async (message, opts) => {
    send(interrupt ? '\x03' : 'y')
    return IO.prototype.confirm.call(lab, message, opts)
  }
  lab.choose = async (message, choices, initial) => {
    if (!interrupt && message.startsWith('Use this Google account')) {
      assert.equal(initial, 'stop')
      send('\x1b[A', '\r')
    } else send(interrupt ? '\x03' : '\r')
    return IO.prototype.choose.call(lab, message, choices, initial)
  }
  lab.file = IO.prototype.file
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')
  const stderr = Object.getOwnPropertyDescriptor(process, 'stderr')
  try {
    Object.defineProperty(process, 'stdin', { configurable: true, value: input })
    Object.defineProperty(process, 'stderr', { configurable: true, value: output })
    await lab.execute()
    await lab.proof()
    assert.equal(privateAnswers.length, 2)
    assert.ok(privateAnswers.every(value => !screen.includes(value)))
    assert.doesNotMatch(screen, /NEVER_ECHO|github_pat_|tskey-api-/)
    const before = lab.snapshot()
    interrupt = true
    await assert.rejects(lab.execute(), { exit: 130 })
    assert.deepEqual(lab.snapshot(), before)
  } finally {
    Object.defineProperty(process, 'stdin', stdin)
    Object.defineProperty(process, 'stderr', stderr)
    input.destroy()
    output.destroy()
  }
})

test('real OpenSSH distinguishes a protected recovery key from an interrupted unprotected pair', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'homelab recovery '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const io = new IO()
  io.cwd = dir
  const [command, ...prefix] = executable('ssh-keygen')
  for (const passphrase of ['', 'only-for-this-test']) {
    const path = join(dir, passphrase ? 'protected' : 'empty')
    const result = spawnSync(command, [...prefix, '-q', '-t', 'ed25519', '-N', passphrase, '-f', path],
      { env: { ...childEnv('ssh-keygen'), HOME: dir, USERPROFILE: dir }, stdio: 'pipe', encoding: 'utf8', timeout: 15000 })
    assert.equal(result.status, 0, result.stderr)
    assert.equal(await io.unlocksWithoutPassphrase(path), !passphrase)
  }
})
