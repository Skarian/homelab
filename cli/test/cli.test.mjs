import assert from 'node:assert/strict'
import { after, test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { GitHub } from '../dist/github.mjs'
import { Lab } from '../dist/lab.mjs'
import { childEnv, IO, readDomain } from '../dist/io.mjs'
import { commands, completion, help, parse, versions } from '../dist/commands.mjs'
import { saveDomain } from '../dist/setup/wizard.mjs'
import { certificate, validate } from '../dist/setup/staging.mjs'
import { pair } from './providers.mjs'

const bin = fileURLToPath(new URL('../dist/main.mjs', import.meta.url))
const host = 'backup.staging.example.test'
const forbidden = 'secret-never-printed'
const logs = mkdtempSync(join(tmpdir(), 'homelab-cli-logs-'))
after(() => rmSync(logs, { recursive: true, force: true, maxRetries: 4 }))
const cli = (...args) => spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', timeout: 10_000,
  env: { ...childEnv('node'), HOMELAB_OPERATIONS_TOKEN: forbidden, HOMELAB_LOG_DIR: logs } })

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'lab fixture ')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 4 }))
  return dir
}

test('version, contextual help and JSON work outside any configured lab', () => {
  assert.equal(cli('-V').stdout.trim(), 'homelab ' + versions.version)
  assert.match(cli().stdout, /homelab doctor/)
  assert.match(cli('help', 'backup', 'restore').stdout, /--snapshot/)
  assert.match(cli('credentials').stdout, /credentials rotate/)
  assert.equal(parse(['host', 'capacity', '--json']).name, 'host capacity')
  assert.throws(() => parse(['host', 'capacity', 'first', 'second']), { exit: 2 })
  const result = cli('--json', 'version')
  assert.equal(result.status, 0)
  assert.equal(result.stderr, '')
  assert.deepEqual(JSON.parse(result.stdout), { ok: true, command: 'version', data: { version: versions.version } })
  const doctor = cli('doctor', '--tools-only', '--json')
  assert.ok([0, 4].includes(doctor.status))
  const { data } = JSON.parse(doctor.stdout)
  assert.ok(data.tools.some(t => t.tool === 'op' && t.required))
  assert.ok(!data.tools.some(t => t.tool === 'python'))
  assert.ok(!data.repo)
})

test('appending help to a command with arguments shows usage without contacting the lab', () => {
  const ssh = cli('vm', 'ssh', 'delphi', '--host', 'first', '--alias', 'my-delphi', '--user', 'owner', '--help')
  assert.equal(ssh.status, 0, ssh.stderr)
  assert.equal(ssh.stdout, cli('vm', 'ssh', '--help').stdout)
  assert.equal(parse(['host', 'capacity', 'first', '-h']).help, true)
  assert.equal(parse(['credentials', 'rotate', 'access', 'platform', '--help']).help, true)
  assert.throws(() => parse(['vm', 'ssh', 'one', 'two', '-h']), { exit: 2 })
  assert.throws(() => parse(['doctor', 'extra', '--help']), { exit: 2 })
  assert.throws(() => parse(['vm', 'ssh']), { exit: 2 })
})

test('noninteractive setup directs agents to preview without reading any provider or repeating approval', () => {
  const result = cli('init', '--domain', 'example.test', '--allow-providers', '--allow-vaults', '--json')
  assert.equal(result.status, 3)
  assert.equal(result.stderr, '')
  const { error } = JSON.parse(result.stdout)
  assert.equal(error.code, 'input_required')
  assert.match(error.effect, /vault access/)
  assert.match(error.resolution, /private interactive terminal/)
  assert.equal(error.retry, 'homelab init --domain example.test --dry-run --json')
  assert.doesNotMatch(result.stdout, /secret-never-printed/)
})

test('every recognized command is discoverable, parses its own syntax and supports help', () => {
  const all = help('').text
  for (const cmd of commands) {
    assert.ok(all.includes(cmd.name))
    const words = cmd.name.split(' ')
    const context = parse([...words, '-h'])
    assert.equal(context.help, true)
    assert.equal(context.name, cmd.name)
    const { data } = help(context.name)
    assert.equal(data.commands.length, 1)
    const advertised = Object.keys(data.options).map(option => option.split(' ')[0])
    for (const flag of cmd.flags) assert.ok(advertised.includes('--' + flag), cmd.name + ' --' + flag)
    if (cmd.positional && !cmd.positional.startsWith('[')) words.push('example')
    assert.equal(parse(words).name, cmd.name)
  }
  for (const shell of ['bash', 'zsh', 'fish', 'powershell']) {
    const { text } = completion(shell)
    assert.match(text, /health/)
    assert.match(text, /--snapshot/)
    assert.match(text, /--check/)
  }
  assert.throws(() => completion('unsupported'), { exit: 2 })
})

test('vm ssh accepts the documented connection and selection options but stays interactive', () => {
  const example = ['vm', 'ssh', 'delphi', '--alias', 'my-delphi', '--user', 'owner']
  const { name, parts, args } = parse([...example, '--host', 'first', '--repo', 'owner/lab'])
  assert.equal(name, 'vm ssh')
  assert.deepEqual(parts, ['delphi'])
  assert.deepEqual({ ...args }, { alias: 'my-delphi', user: 'owner', host: 'first', repo: 'owner/lab' })
  for (const flag of ['--json', '--no-input']) {
    assert.throws(() => parse([...example, flag]), { exit: 2 })
    assert.ok(!help(name).text.includes(flag))
  }
  for (const shell of ['bash', 'zsh', 'fish', 'powershell']) {
    const line = completion(shell).text.split('\n').find(row => row.includes('vm ssh'))
    for (const flag of ['--host', '--repo', '--alias', '--user']) assert.ok(line.includes(flag), shell + ' ' + flag)
    assert.doesNotMatch(line, /--json|--no-input/)
  }
})

test('errors use one JSON record and never reflect unknown arguments, credentials or stdin', () => {
  for (const args of [['vm', 'stop', '202', '--yes'], ['vm', 'ssh', '202'], ['health', '--host', 'a', '--host=b'],
    ['staging', 'start', '--minutes'], ['health', '--' + forbidden], ['backup', 'restore'], ['host', 'inspect', '../bad']]) {
    const result = cli(...args, '--json')
    assert.equal(result.status, 2)
    assert.equal(result.stderr, '')
    assert.equal(JSON.parse(result.stdout).error.code, 'usage')
    assert.ok(!result.stdout.includes(forbidden))
  }
  assert.match(JSON.parse(cli('staging', 'start', '--minutes', '--json').stdout).error.message, /--minutes needs a value/)
  assert.match(JSON.parse(cli('health', '--host', 'a', '--host=b', '--json').stdout).error.message, /--host only once/)
  const result = cli('health', '--json')
  assert.equal(result.status, 1)
  assert.match(JSON.parse(result.stdout).error.message, /HOMELAB_DOMAIN/)
  assert.ok(!result.stdout.includes(forbidden))
})

test('Unix op receives JSON on a pipe and passes arguments literally', { skip: process.platform === 'win32' }, async t => {
  const dir = temporary(t)
  const hook = join(dir, 'hook')
  writeFileSync(hook, 'exit 99\n')
  writeFileSync(join(dir, 'op'), `#!/usr/bin/env node
    const fs = require('node:fs')
    if (!fs.fstatSync(0).isFIFO()) process.exit(2)
    if (process.argv.length !== 5 || process.argv[4] !== '$(exit 1) *') process.exit(3)
    if (JSON.parse(fs.readFileSync(0, 'utf8')).value.length !== 131072) process.exit(4)
    console.log('ok')
  `, { mode: 0o700 })
  const path = process.env.PATH
  try {
    process.env.PATH = dir
    const env = { PATH: dirname(process.execPath), BASH_ENV: hook, HOME: dir }
    const io = new IO()
    for (const verb of ['get', 'create', 'edit'])
      assert.equal(await io.run('op', ['item', verb, '$(exit 1) *'], {
        env, isolated: true, data: { value: 'x'.repeat(131072) },
      }), 'ok')
  } finally { process.env.PATH = path }
})

test('external tools receive only the intended credentials', () => {
  const keys = ['OP_SERVICE_ACCOUNT_TOKEN', 'OP_SESSION_OTHER', 'RCLONE_CONFIG', 'GITHUB_TOKEN', 'GH_TOKEN',
    'CF_API_TOKEN', 'LEGO_DOMAINS', 'HOMELAB_PVE_READERS', 'OPERATIONS_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'NODE_OPTIONS']
  const before = { ...process.env }
  try {
    for (const key of keys) process.env[key] = forbidden
    const env = childEnv('cf')
    for (const key of keys) assert.equal(env[key], undefined)
    const op = childEnv('op', { OP_SERVICE_ACCOUNT_TOKEN: 'specific' })
    assert.equal(op.OP_SESSION_OTHER, undefined)
    assert.equal(op.OP_SERVICE_ACCOUNT_TOKEN, 'specific')
    assert.equal(childEnv('op').OP_SESSION_OTHER, forbidden)
  } finally {
    for (const key of keys) {
      if (before[key] === undefined) delete process.env[key]
      else process.env[key] = before[key]
    }
  }
})

test('owner calls keep desktop integration and service checks cannot prompt the owner', t => {
  const original = process.env
  t.after(() => { process.env = original })
  process.env = { OP_BIOMETRIC_UNLOCK_ENABLED: 'true', op_biometric_unlock_enabled: 'true', OP_SESSION_test: forbidden }
  assert.equal(childEnv('op').OP_BIOMETRIC_UNLOCK_ENABLED, 'true')
  for (const extra of [{ OP_SERVICE_ACCOUNT_TOKEN: 'scoped' }, { OP_BIOMETRIC_UNLOCK_ENABLED: 'false' }]) {
    const env = childEnv('op', extra)
    assert.equal(env.OP_BIOMETRIC_UNLOCK_ENABLED, 'false')
    assert.equal(env.op_biometric_unlock_enabled, undefined)
    assert.equal(env.OP_SESSION_test, undefined)
  }
  assert.equal(process.env.OP_BIOMETRIC_UNLOCK_ENABLED, 'true')
})

test('a real clone keeps local edits, Git index and unrelated files intact during domain sync', async t => {
  const io = new IO()
  io.cwd = temporary(t)
  const git = (...args) => io.run('git', args, { env: { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(io.cwd, 'empty') } })
  await git('init', '--quiet')
  await git('remote', 'add', 'origin', 'git@github.com:owner/lab.git')
  mkdirSync(join(io.cwd, 'config'))
  const domain = join(io.cwd, 'config/domain')
  writeFileSync(domain, 'upstream.test\n')
  await git('add', 'config/domain')
  await git('-c', 'user.name=fixture', '-c', 'user.email=cli@example.test', '-c', 'commit.gpgsign=false',
    'commit', '-qm', 'fixture')
  // Git for Windows can normalize drive casing and expand the short name
  // used by the runner's temporary folder.
  if (process.platform === 'win32') io.cwd = io.cwd.replace(/^[A-Z]:/, drive => drive.toLowerCase())
  assert.equal(await io.checkout(), 'owner/lab')
  writeFileSync(join(io.cwd, 'other'), 'keep')
  await git('add', 'other')
  const index = await git('write-tree')
  await saveDomain(io, readDomain(io.cwd), 'owner.test')
  assert.equal(readDomain(io.cwd), 'owner.test\n')
  await assert.rejects(saveDomain(io, 'owner.test\n', 'third.test'), /local|changes/i)
  assert.equal(readDomain(io.cwd), 'owner.test\n')
  assert.equal(await git('write-tree'), index)
  assert.equal(await git('show', ':other'), 'keep')
  await git('remote', 'set-url', 'origin', 'https://wrong.invalid/owner/lab')
  await assert.rejects(io.checkout(), /github.com/)
})

test('checkout refuses a different Git root before changing folders or reading its remote', async t => {
  const io = new IO()
  const folder = temporary(t)
  const other = temporary(t)
  mkdirSync(join(folder, '.git'))
  mkdirSync(join(folder, 'config'))
  writeFileSync(join(folder, 'config/domain'), 'example.test\n')
  io.cwd = folder
  io.run = async (tool, args) => {
    assert.equal(tool, 'git')
    assert.deepEqual(args, ['rev-parse', '--show-toplevel'])
    return other
  }
  await assert.rejects(io.checkout(), /different project folder/)
  assert.equal(io.cwd, folder)
})

test('GitHub variables can span pages and an incomplete result cannot hide a binding', async () => {
  const gh = new GitHub(new IO(), 'owner/lab')
  gh.api = path => ({ total_count: 31, variables: path.endsWith('&page=1')
    ? Array.from({ length: 30 }, (_, i) => ({ name: String(i) })) : [{ name: 'LAB_DOMAIN' }] })
  assert.equal((await gh.list('actions/variables', 'variables')).at(-1).name, 'LAB_DOMAIN')
  gh.api = () => ({ total_count: 31, variables: [] })
  await assert.rejects(gh.list('actions/variables', 'variables'), /Incomplete/)
})

test('owner reads require the matching private lab receipt before any password lookup', async () => {
  const io = new IO(), vault = 'v'.repeat(26), recovery = 'r'.repeat(26)
  const vars = { LAB_DOMAIN: 'example.test', OP_VAULT: 'existing', RECOVERY_VAULT_ID: recovery }
  const receipt = { target: { domain: vars.LAB_DOMAIN, repo: 'other/lab' }, binding: { lab: vault, recovery } }
  const item = { title: 'homelab-setup', vault: { id: vault } }
  const original = process.env
  process.env = childEnv('node')
  let reads = 0
  try {
    io.run = (tool, args) => {
      if (tool === 'gh') {
        if (args[7].endsWith('/LAB_DOMAIN')) return JSON.stringify({ value: vars.LAB_DOMAIN })
        const variables = Object.entries(vars).map(([name, value]) => ({ name, value }))
        return JSON.stringify({ total_count: variables.length, variables })
      }
      assert.equal(tool, 'op')
      if (args[0] === 'read') {
        reads++
        assert.equal(args[1], 'op://' + vault + '/monitoring/password')
        return forbidden
      }
      assert.deepEqual(args.slice(0, 5), ['item', 'get', 'homelab-setup', '--vault', 'existing'])
      return JSON.stringify({ ...item, fields: [{ label: 'receipts', value: JSON.stringify(receipt) }] })
    }
    io.request = async (name, path, { bearer }) => {
      assert.equal(name, 'enroll.example.test')
      assert.equal(bearer, forbidden)
      return { hosts: [], domain: vars.LAB_DOMAIN }
    }
    const lab = await Lab.open(io, 'owner/lab')
    await assert.rejects(lab.hosts(), /receipt/)
    assert.equal(reads, 0)
    receipt.target.repo = 'owner/lab'
    await lab.hosts()
    await lab.worker('history')
    assert.equal(reads, 1)
  } finally { process.env = original }
})

test('the HTTPS transport pins CA, address and DNS identity, hides provider text and refuses redirects', async t => {
  const { key, chain } = pair(temporary(t), host)
  const ca = readFileSync(chain, 'utf8'), io = new IO()
  const server = createServer({ key: readFileSync(key), cert: ca }, (req, res) => {
    if (req.url === '/redirect') res.writeHead(302, { Location: '/ok' })
    else if (req.url === '/invalid') res.writeHead(500)
    else {
      assert.equal(req.headers.authorization, 'Bearer ' + forbidden)
      assert.equal(req.socket.servername, host)
      return res.end('{"verified":true}')
    }
    res.end(forbidden)
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const options = { address: '127.0.0.1', port: server.address().port, ca, bearer: forbidden, reason: 'provider failed' }
  assert.deepEqual(await io.request(host, '/ok', options), { verified: true })
  await assert.rejects(io.request('wrong.test', '/ok', options), /provider failed[\s\S]+(?:ALTNAME|hostname|altnames)/i)
  await assert.rejects(io.request(host, '/ok', { ...options, ca: undefined }), /provider failed/)
  await assert.rejects(io.request(host, '/redirect', options), err => err.message.includes('HTTP 302') && !err.message.includes(forbidden))
  await assert.rejects(io.request(host, '/invalid', options), err => err.message.includes('HTTP 500') && !err.message.includes(forbidden))
})

test('local TLS validation rejects another name or key and lego sees the DNS secret only in its environment', async t => {
  const dir = temporary(t), { key, chain } = pair(dir, host)
  const io = new IO(), run = io.run.bind(io)
  const terms = 'https://letsencrypt.org/documents/current.pdf'
  let version, output
  io.choose = async () => 'lego'
  io.request = async () => ({ meta: { termsOfService: terms } })
  io.run = (name, args, opts) => {
    if (name !== 'lego') return run(name, args, { ...opts, env: { SSL_CERT_FILE: chain } })
    if (args[0] === '--version') return 'lego version ' + version + '.1.2'
    assert.equal(version === 5 ? args[0] : args.at(-1), 'run')
    assert.ok(args.includes(host) && !args.includes(forbidden))
    assert.deepEqual(opts.env, { CF_DNS_API_TOKEN: forbidden })
    output = opts.cwd
    mkdirSync(join(output, 'certificates'))
    copyFileSync(chain, join(output, 'certificates', host + '.crt'))
    copyFileSync(key, join(output, 'certificates', host + '.key'))
  }
  const lab = { io, get: (_, field) => field === 'email' ? 'me@example.test' : forbidden }
  for (version of [4, 5]) {
    const result = await certificate(lab, 'example.test', terms, true)
    assert.deepEqual(Object.keys(result).sort(), ['chain-base64', 'key-base64'])
    assert.ok(!existsSync(output))
  }
  await assert.rejects(certificate(lab, 'example.test', 'stale', true), /agreement/)
  await assert.rejects(validate(io, 'other.example.test', chain, key), /single-name/)
  await assert.rejects(validate(io, host, chain, pair(temporary(t), host).key), /matching key/)
})
