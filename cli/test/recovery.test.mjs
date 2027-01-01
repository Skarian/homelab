import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs, { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parse } from '../dist/commands.mjs'
import { Diagnostics, latestLog } from '../dist/diagnostics.mjs'
import { GitHub } from '../dist/github.mjs'
import { childEnv, IO, sha256, Stop } from '../dist/io.mjs'
import { isLogin } from '../dist/setup/access.mjs'
import { actions } from '../dist/setup/create.mjs'
import { usb } from '../dist/usb.mjs'
import { readField } from '../dist/vault.mjs'
import { Providers, pair, secret } from './providers.mjs'

const bin = fileURLToPath(new URL('../dist/main.mjs', import.meta.url))
const provider = message => new Stop(message, 'provider')

function temporary(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'homelab-recovery-')))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  return dir
}

test('every command records its ending, and only failures are announced', t => {
  const dir = temporary(t)
  const run = (...args) => {
    const before = existsSync(dir) ? readdirSync(dir) : []
    const out = spawnSync(process.execPath, [bin, ...args], { cwd: dir, encoding: 'utf8',
      env: { ...childEnv('node'), HOME: dir, USERPROFILE: dir, HOMELAB_LOG_DIR: join(dir, 'logs') } })
    const names = existsSync(join(dir, 'logs')) ? readdirSync(join(dir, 'logs')) : []
    return { ...out, before, count: names.length }
  }
  for (const args of [['--help'], ['completion', 'bash'], ['logs'], ['help', 'usb']]) assert.equal(run(...args).count, 0)
  const ok = run('version')
  assert.equal(ok.count, 1)
  assert.doesNotMatch(ok.stderr, /Private log/)
  const last = () => latestLog(join(dir, 'logs'))
  assert.deepEqual(last().events.map(e => e.event), ['start', 'finish'])
  const typo = run('pasted-secret-' + secret)
  assert.equal(typo.status, 2)
  assert.doesNotMatch(typo.stderr, /Private log/)
  assert.deepEqual(last().events.map(e => [e.event, e.command ?? e.exit ?? e.code]), [['start', 'unrecognized'], ['stopped', 'usage'], ['finish', 2]])
  assert.doesNotMatch(JSON.stringify(last()), /NEVER_ECHO/)
  const missing = run('connect', '--no-input')
  assert.equal(missing.status, 3)
  assert.equal(last().events.at(-2).event, 'stopped')
  const id = last().events[0].id
  assert.match(run('logs', '--command', id).stdout, /connect/)
  assert.match(run('logs', '--command', '0'.repeat(12)).stderr, /No local log for command/)
  assert.equal(run('logs', '--command', 'nope').status, 2)
})

test('a signal is recorded before the command ends', async t => {
  // Windows cannot deliver a catchable kill, so raise the event in the child.
  const windows = process.platform === 'win32'
  const dir = temporary(t)
  const hang = join(dir, 'hang.mjs')
  writeFileSync(hang, `setInterval(() => {}, 1000)\nprocess.argv = [process.argv[0], 'homelab', 'usb', 'verify', 'x.iso']\n` +
    `import { IO } from ${JSON.stringify(new URL('../dist/io.mjs', import.meta.url).href)}\n` +
    `IO.prototype.request = () => { console.log('waiting'); ${windows ? "setTimeout(() => process.emit('SIGTERM'), 1000); " : ''}return new Promise(() => {}) }\nawait import(${JSON.stringify(pathToFileURL(bin).href)})\n`)
  writeFileSync(join(dir, 'x.iso'), 'image')
  const child = spawn(process.execPath, [hang], { cwd: dir, env: { ...childEnv('node'), HOMELAB_LOG_DIR: join(dir, 'logs') } })
  await new Promise(resolve => child.stdout.once('data', resolve))
  assert.equal(latestLog(join(dir, 'logs')).unfinished, true)
  if (!windows) child.kill('SIGTERM')
  const [code, signal] = await new Promise(resolve => child.once('close', (...args) => resolve(args)))
  assert.equal(windows ? code : signal, windows ? 143 : 'SIGTERM')
  const { events } = latestLog(join(dir, 'logs'))
  assert.deepEqual(events.slice(-2).map(e => [e.event, e.signal ?? e.exit]), [['stopped', 'SIGTERM'], ['finish', 143]])
})

test('logs prefers a failed or unfinished command over later successes and ignores failed log reads', t => {
  const dir = temporary(t)
  const write = (command, end) => {
    const trace = new Diagnostics()
    trace.start(command, 'test', dir)
    const path = trace.path
    end?.(trace)
    if (end) trace.finish(0); else trace.close()
    // Order is by timestamp in the name.
    const until = Date.now() + 3
    while (Date.now() < until);
    return path
  }
  const good = write('version', () => {})
  assert.equal(latestLog(dir).path, good)
  const hung = write('init')
  write('status', () => {})
  write('logs', trace => trace.failure('Read', 'no access'))
  assert.equal(latestLog(dir).path, hung)
  assert.equal(latestLog(dir).unfinished, true)
})

test('old logs go only when they are both past 90 days and beyond the newest 200', t => {
  const dir = temporary(t)
  const day = 86400_000
  const add = (age, i) => writeFileSync(join(dir, new Date(Date.now() - age * day + i).toISOString().replace(/[:.]/g, '-') +
    '-' + String(i).padStart(12, '0') + '.jsonl'), '{}\n')
  for (let i = 0; i < 5; i++) add(200, i)
  writeFileSync(join(dir, 'mine.txt'), 'keep')
  const start = () => { const trace = new Diagnostics(); trace.start('version', 'test', dir); trace.finish(0) }
  start()
  assert.equal(readdirSync(dir).length, 7, 'old logs stay while there are few')
  for (let i = 5; i < 210; i++) add(30, i)
  start()
  const left = readdirSync(dir)
  assert.ok(left.includes('mine.txt'))
  assert.ok(!left.some(name => /-0{11}[0-4]\.jsonl$/.test(name)))
  assert.equal(left.length, 205 + 3, 'recent logs stay beyond the newest 200')
})

test('named rows hide only private values, and true or false is never a secret', () => {
  const trace = new Diagnostics()
  trace.protectFields([{ key: 'memory', value: '4096' }, { key: 'cipassword', value: 'guest-pass' }, { name: 'LAB_MONITORING', value: 'true' },
    { name: 'LAB_DOMAIN', value: 'example.test' }, { name: 'DEPLOY_TOKEN', value: 'deploy-value' }])
  assert.equal(trace.clean('memory 4096 true example.test'), 'memory 4096 true example.test')
  assert.doesNotMatch(trace.clean('guest-pass deploy-value'), /guest-pass|deploy-value/)
  // 1Password fields, Cloudflare token results and Tailscale keys.
  trace.protectFields({ fields: [{ id: 'x', label: 'secret-access-key', type: 'CONCEALED', value: 'op-field-value' }] })
  trace.protectFields({ id: 'token-id', name: 'homelab', value: 'cloudflare-token-value' })
  trace.protectFields({ id: 'k1', key: 'tailscale-key-value', description: 'homelab' })
  assert.doesNotMatch(trace.clean('op-field-value cloudflare-token-value tailscale-key-value'), /value/)
})

test('the command ID goes to the lab Worker and to no other service', async t => {
  const dir = temporary(t)
  const { chain, key } = pair(dir, 'enroll.example.test')
  const seen = []
  const server = createServer({ cert: readFileSync(chain), key: readFileSync(key) }, (req, res) => {
    seen.push([req.headers.host.split(':')[0], req.headers['x-homelab-command']])
    res.writeHead(req.url === '/off' ? 409 : 200).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const io = new IO()
  const opts = { address: '127.0.0.1', port: server.address().port, ca: readFileSync(chain, 'utf8'), reason: 'failed' }
  await io.request('enroll.example.test', '/', opts)
  assert.deepEqual(seen, [['enroll.example.test', io.diagnostics.id]])
  assert.equal(await io.request('enroll.example.test', '/off', { ...opts, absent: [409] }), null)
  assert.deepEqual(io.diagnostics.failures, [])
  await assert.rejects(io.request('enroll.example.test', '/off', opts), /HTTP 409/)
  await assert.rejects(io.request('api.github.com', '/', opts)) // The certificate names only the Worker.
  assert.ok(seen.every(([host]) => host === 'enroll.example.test'))
})

function github(run) {
  const io = new IO()
  io.json = true
  io.pollDelay = 0
  io.run = async (tool, args, opts) => run(args[args.indexOf('--method') + 2] ?? args.join(' '), opts.data)
  return new GitHub(io, 'owner/lab')
}

test('a dispatch carries the command ID and falls back only when an older workflow refuses that input', async () => {
  const sent = []
  let error
  const gh = github((path, data) => {
    sent.push(data.inputs)
    if (error && 'command' in data.inputs) throw provider(error)
    return JSON.stringify({ workflow_run_id: 7 })
  })
  assert.equal(await gh.dispatch('power', { node: 'first' }), 7)
  assert.deepEqual(sent.splice(0), [{ node: 'first', command: gh.io.diagnostics.id }])
  error = 'gh: Unexpected inputs provided: ["command"] (HTTP 422)'
  assert.equal(await gh.dispatch('power', { node: 'first' }), 7)
  assert.deepEqual(sent.splice(0).map(i => 'command' in i), [true, false])
  for (error of ['gh: Unexpected inputs provided: ["node"] (HTTP 422)', 'connection reset']) {
    await assert.rejects(gh.dispatch('power', { node: 'first' }), { code: 'unconfirmed' })
    assert.equal(sent.splice(0).length, 1)
  }
})

test('waiting for a run survives brief read failures but not a refusal or a long outage', async () => {
  let failures = 3, message = 'connection reset', reads = 0
  const gh = github(path => {
    reads++
    if (failures-- > 0) throw provider(message)
    failures = 0
    if (path.includes('/jobs')) return JSON.stringify({ total_count: 1, jobs: [{ name: 'homelab / deploy', conclusion: 'skipped' }] })
    return JSON.stringify({ id: 5, event: 'workflow_dispatch', head_branch: 'main', path: '.github/workflows/deploy.yml',
      status: 'completed', conclusion: 'skipped', display_title: 'Enrollment dispatch check' })
  })
  await gh.wait(5, 'deploy')
  for ([failures, message, reads] of [[99, 'gh: Not Found (HTTP 404)', 0], [99, 'To get started, run gh auth login', 0]]) {
    await assert.rejects(gh.wait(5, 'deploy'))
    assert.equal(reads, 1)
  }
  failures = 99, message = 'gh: HTTP 502', reads = 0
  await assert.rejects(gh.wait(5, 'deploy'), /502/)
  assert.equal(reads, 12)
})

test('a pasted GitHub token survives a failed check and is not requested twice', async t => {
  const p = new Providers(t)
  const run = p.run.bind(p)
  let broken = true
  p.run = (tool, args, opts) => {
    if (broken && tool === 'gh' && args.some(a => /actions\/runs\/\d+$/.test(a))) throw provider('connection reset')
    return run(tool, args, opts)
  }
  await assert.rejects(p.execute(), /connection reset/)
  const token = readField(p.item(0, 'github'), 'actions-token')
  assert.match(token, /^github_pat_/)
  broken = false
  await p.execute()
  assert.equal(readField(p.item(0, 'github'), 'actions-token'), token)
  assert.equal(readField(p.item(0, 'github'), 'homelab-test'), 'passed')
  assert.equal(p.prompts.filter(text => text.startsWith('Paste the new')).length, 1)
})

test('a GitHub token refused by its test is never saved', async t => {
  const p = new Providers(t)
  const request = p.request.bind(p)
  p.request = (host, path, opts) => host === 'api.github.com' ? Promise.reject(provider('GitHub token test failed. (HTTP 403)')) : request(host, path, opts)
  await assert.rejects(p.execute(), /HTTP 403/)
  assert.equal(p.item(0, 'github'), undefined)
})

test('a finished Google sign-in is kept when Google is slow to verify it', async t => {
  const p = new Providers(t)
  const request = p.request.bind(p)
  let broken = true
  p.request = (host, path, opts) => broken && host === 'www.googleapis.com' ? Promise.reject(provider('timed out')) : request(host, path, opts)
  await assert.rejects(p.execute(), /sign-in is saved in 1Password/)
  const consents = () => p.writes.filter(w => w === 'consent').length
  assert.equal(consents(), 1)
  assert.equal(readField(p.item(0, 'vm-backup'), 'homelab-account'), '')
  broken = false
  await p.execute()
  assert.equal(consents(), 2)
  assert.ok(readField(p.item(0, 'vm-backup'), 'homelab-account'))
  assert.equal(p.prompts.filter(text => text.startsWith('Use this Google account')).length, 1)
})

test('only a clear 1Password refusal clears the service account reservation', async t => {
  for (const [stderr, kept] of [['[ERROR] 403: Forbidden. You do not have permission.', false], ['context deadline exceeded', true]]) {
    const p = new Providers(t)
    const run = p.run.bind(p)
    p.run = (tool, args, opts) => {
      if (tool === 'op' && args[0] === 'service-account' && args[1] === 'create' && args.at(-1) !== '--help')
        throw opts.failure(stderr) ?? provider(opts.reason)
      return run(tool, args, opts)
    }
    await assert.rejects(p.execute(), /Check permission to create/)
    assert.equal(!!p.state()['account-production']?.pending, kept)
    if (kept) continue
    p.run = run
    await p.execute()
    assert.ok(!p.prompts.some(text => text.startsWith('Type the reserved')))
  }
})

test('GitHub and passkey owners are accepted without becoming contact addresses', async t => {
  for (const value of ['a@b.co', 'alice@github', 'al-ice@passkey']) assert.ok(isLogin(value))
  for (const value of ['alice', 'alice@gitlab', '@github', 'a b@github']) assert.ok(!isLogin(value))
  const p = new Providers(t)
  const run = p.run.bind(p), ask = p.ask.bind(p)
  p.run = (tool, args, opts) => tool === 'tailscale' ? run(tool, args, opts).replace('owner@lab.test', 'alice@github') : run(tool, args, opts)
  p.ask = async (text, opts) => {
    if (text.startsWith('Tailscale owner login')) return opts.defaultValue
    if (!text.startsWith('Email for')) return ask(text, opts)
    assert.equal(opts.defaultValue, undefined)
    return 'alice@example.test'
  }
  await p.execute()
  assert.equal(readField(p.item(0, 'dashboards'), 'owner'), 'alice@github')
  assert.equal(readField(p.item(0, 'monitoring'), 'email'), 'alice@example.test')
})

test('repositories that cannot run the shared workflows are caught before setup continues', async () => {
  const check = policy => {
    const gh = github(() => JSON.stringify(policy))
    const warned = []
    gh.io.warn = text => warned.push(text)
    return actions(gh, true).then(() => warned)
  }
  await assert.rejects(check({ enabled: true, allowed_actions: 'local_only' }), /only lets owner\/lab run its own actions/)
  assert.match((await check({ enabled: true, allowed_actions: 'selected' }))[0], /only runs selected actions/)
  assert.deepEqual(await check({ enabled: true, allowed_actions: 'all' }), [])
})

test('USB downloads work without hard links and an older official image is not called corrupt', async t => {
  const io = new IO()
  io.json = io.yes = true
  io.cwd = temporary(t)
  const image = (text, commit) => {
    const tag = 'homelab-usb-' + commit.repeat(40), name = 'homelab-installer.iso'
    return { tag_name: tag, target_commitish: commit.repeat(40), draft: false, prerelease: false, assets: [{ name, size: text.length,
      state: 'uploaded', digest: 'sha256:' + sha256(text), browser_download_url: `https://github.com/Skarian/homelab/releases/download/${tag}/${name}` }] }
  }
  io.request = async () => [image('newest', 'a'), image('older', 'b')]
  t.mock.method(globalThis, 'fetch', async () => new Response('newest'))
  let taken = false
  const link = t.mock.method(fs.promises, 'link', async (from, to) => {
    if (taken) writeFileSync(to, 'mine')
    throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' })
  })
  syncBuiltinESMExports()
  t.after(() => { link.mock.restore(); syncBuiltinESMExports() })
  const saved = await usb(io, 'download', 'new.iso')
  assert.equal(saved.data.revision, 'a'.repeat(40))
  assert.match(saved.text, /Built from/)
  assert.deepEqual(readdirSync(io.cwd), ['new.iso'])
  assert.equal(readFileSync(join(io.cwd, 'new.iso'), 'utf8'), 'newest')
  taken = true
  await assert.rejects(usb(io, 'download', 'other.iso'), /Could not read or save/)
  assert.equal(readFileSync(join(io.cwd, 'other.iso'), 'utf8'), 'mine')
  assert.deepEqual(readdirSync(io.cwd).sort(), ['new.iso', 'other.iso'])
  writeFileSync(join(io.cwd, 'old.iso'), 'older')
  await assert.rejects(usb(io, 'verify', 'old.iso'), error => {
    assert.equal(error.code, 'outdated')
    assert.match(error.message, /genuine older installer, homelab-usb-b/)
    return !/Do not flash/.test(error.message)
  })
  writeFileSync(join(io.cwd, 'old.iso'), 'wrong')
  await assert.rejects(usb(io, 'verify', 'old.iso'), /Do not flash/)
})

test('logs accepts a command ID', () => {
  assert.equal(parse(['logs', '--lab', '--command', 'a'.repeat(12)]).args.command, 'a'.repeat(12))
})
