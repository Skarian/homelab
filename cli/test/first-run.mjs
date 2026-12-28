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
import { executable, IO } from '../dist/io.mjs'
import { verifyKey } from '../dist/setup/access.mjs'
import { Vault } from '../dist/vault.mjs'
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
  if (process.env.TEST_OP_VERSION) assert.equal(op(['--version']), process.env.TEST_OP_VERSION)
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
  assert.ok(!report.text.includes(dir))
  assert.equal(reads.length, 1)
  await assert.rejects(lab.execute('init', { 'dry-run': true }), /cannot see an account from this terminal/)
  assert.equal(reads.length, 2)
  assert.deepEqual(lab.writes, [])
})

test('real op reads eight managed items in one batch from a loopback Connect fixture', async t => {
  const lab = new Providers(t)
  const id = 'v'.repeat(26)
  const rows = Array.from('abcdefgh', letter => ({
    id: letter.repeat(26), title: 'test-' + letter, vault: { id }, version: 1, category: 'LOGIN',
  }))
  // A separate event loop serves the synchronous CLI. Connect supports item get,
  // so supply the list locally and exercise the actual batch request and parser.
  const server = new Worker(new URL('./connect.mjs', import.meta.url), { workerData: rows, env: {} })
  t.after(() => server.terminate())
  const [port] = await once(server, 'message')
  const env = { ...emptyProfile(lab.cwd), OP_CONNECT_HOST: 'http://127.0.0.1:' + port, OP_CONNECT_TOKEN: 'fixture' }
  const real = new IO()
  real.cwd = env.HOME
  let reads = 0
  lab.run = (tool, args, opts) => {
    assert.equal(tool, 'op')
    if (args[1] === 'list') return JSON.stringify(rows)
    assert.deepEqual(args, ['item', 'get', '-', '--vault', id, '--reveal', '--format=json'])
    assert.equal(++reads, 1)
    // Compare with the original transport using only the synthetic profile.
    const [bin] = executable('op')
    const direct = spawnSync(bin, args, { cwd: real.cwd, env, input: JSON.stringify(opts.data), timeout: 10000 })
    t.diagnostic('Direct Node stdin control exit status: ' + direct.status)
    return real.run(tool, args, { ...opts, isolated: true, env, timeout: 10 })
  }
  const vault = new Vault(lab, 'fixture', [{ id, name: 'fixture' }], rows.map(row => row.title))
  assert.equal(reads, 1)
  for (const row of rows) assert.equal(vault.items[row.title].id, row.id)
})

test('real OpenSSH accepts the setup stdin format and rejects a malformed public key', () => {
  const io = new IO()
  const log = []
  io.log = line => log.push(line)
  const blob = Buffer.concat([Buffer.from('0000000b7373682d6564323535313900000020', 'hex'), Buffer.alloc(32, 1)])
  verifyKey(io, 'ssh-ed25519 ' + blob.toString('base64') + ' test')
  assert.match(log[0], /^LAN recovery fingerprint SHA256:/)
  assert.throws(() => verifyKey(io, 'ssh-ed25519 AAAA test'), /Invalid LAN recovery public key/)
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
  lab.ask = async (message, hidden) => {
    let answer
    if (interrupt) answer = '\x03'
    else if (message.includes('Desktop client')) {
      const path = join(dir, 'Desktop client.json')
      const client_id = [111, 222][lab.consent++] + '-abc.apps.googleusercontent.com'
      writeFileSync(path, JSON.stringify({ installed: { client_id, client_secret: 'NEVER_ECHO' } }))
      answer = '"' + path + '"'
    } else {
      answer = await reply(message, hidden)
      if (hidden) privateAnswers.push(answer)
    }
    setImmediate(() => input.write(answer + '\r'))
    return IO.prototype.ask.call(lab, message, hidden)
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
