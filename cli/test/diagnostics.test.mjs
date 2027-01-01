import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { createServer } from 'node:https'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { allReads, IO, Stop, childEnv } from '../dist/io.mjs'
import { GitHub } from '../dist/github.mjs'
import { cf } from '../dist/setup/cloudflare.mjs'
import { Diagnostics, latestLog } from '../dist/diagnostics.mjs'
import { opAccessError } from '../dist/sessions.mjs'
import { Providers, pair, secret } from './providers.mjs'
import { logs } from '../dist/logs.mjs'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'homelab-diag-'))
  const io = new IO()
  io.diagnostics.start('init', 'test', join(dir, 'logs'))
  t.after(() => { io.diagnostics.close(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  return { io, dir }
}

function resumed(t) {
  const p = new Providers(t)
  p.partialLab()
  Object.assign(p.envs.production.variables, { TAILSCALE_FEDERATED_CLIENT_ID: 'preexisting', TAILSCALE_FEDERATED_AUDIENCE: 'old' })
  p.keys.preexisting = { id: 'preexisting', keyType: 'federated', issuer: 'https://token.actions.githubusercontent.com',
    subject: 'repo:' + p.repo + ':environment:production', audience: 'old', scopes: ['auth_keys'], tags: ['tag:ci'] }
  return p
}

test('credential proof selects private delivery only after the production receipt and all item versions match', async t => {
  const p = new Providers(t)
  await p.execute('init', { staging: true })
  const staging = {}, wrong = {}, early = {}, enabled = {}, changed = {}
  await p.proof('staging', {}, staging)
  assert.equal(staging.delivery, undefined)
  await assert.rejects(p.proof('production', { LAB_DOMAIN: 'wrong.example' }, wrong), /Wrong credential receipt/)
  assert.match(wrong.stage, /repository, domain/)
  assert.equal(wrong.delivery, undefined)
  p.request = async () => { throw new Error('provider refused') }
  await assert.rejects(p.proof('production', {}, early), /provider refused/)
  assert.match(early.stage, /Cloudflare Workers/)
  assert.ok(early.delivery.AWS_ACCESS_KEY_ID)
  assert.equal(early.delivery.DEPLOY_TOKEN, undefined)
  p.active()
  await assert.rejects(p.proof('production', {}, enabled), /provider refused/)
  assert.ok(enabled.delivery.DEPLOY_TOKEN)
  p.item(0, 'monitoring').version++
  await assert.rejects(p.proof('production', {}, changed), /Unexpected credential item/)
  assert.match(changed.stage, /version of monitoring/)
  assert.equal(changed.delivery, undefined)
})

test('partial setup finds every missing tag together, reuses the key and creates only the missing dashboard client', async t => {
  const p = resumed(t)
  const request = p.request.bind(p)
  const calls = []
  p.policy = JSON.stringify({ grants: [], tagOwners: { 'tag:private': [secret] } })
  p.request = async (host, path, opts) => {
    if (host === 'api.tailscale.com' && opts.bearer) {
      calls.push([opts.method, path, opts.bearer, opts.activity])
    }
    return request(host, path, opts)
  }
  await p.execute()
  assert.equal(calls.filter(([method, path]) => path.endsWith('/acl') && method === 'GET').length, 2)
  assert.match(p.policy, /tag:private/)
  assert.equal(p.writes.filter(w => w === 'policy').length, 1)
  assert.equal(new Set(calls.map(call => call[2])).size, 1)
  assert.deepEqual(calls.slice(0, 3).map(c => c[1]), ['/api/v2/device/node', '/api/v2/tailnet/-/acl', '/api/v2/tailnet/-/settings'])
  assert.deepEqual(calls.filter(c => c[0] === 'POST').map(c => c[3]),
    ['Validating Tailscale policy changes...', 'Saving Tailscale policy...', 'Tailscale · create the dashboard OAuth client for tag:homelab-issuer...'])
  assert.match(p.output.join('\n'), /tag:ci.*tag:homelab-test.*tag:homelab-issuer/s)
  assert.doesNotMatch(p.output.join('\n'), /tag:private|NEVER_ECHO/)
  const before = calls.length
  await p.execute()
  assert.equal(calls.length, before)
})

test('init keeps the exact failure after verifying a temporary key, including the preceding successful checks', async t => {
  const p = resumed(t)
  const request = p.request.bind(p)
  const host = 'api.tailscale.com'
  const { key, chain } = pair(p.cwd, host)
  const server = createServer({ key: readFileSync(key), cert: readFileSync(chain) }, (req, res) => {
    const message = 'tag:homelab-issuer is not owned by this credential.\nChange the tag owner.'
    res.writeHead(400, { 'X-Tailscale-Request-Id': 'test-400' })
    res.end(JSON.stringify({ message, data: { token: secret }, details: [{ field: 'tags', code: 555 }] }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  p.diagnostics.start('init', 'test', join(p.cwd, 'logs'))
  p.request = async (target, path, opts) => {
    if (target === host && path.endsWith('/keys') && opts.method === 'POST')
      return IO.prototype.request.call(p, target, path,
        { ...opts, ca: readFileSync(chain, 'utf8'), address: '127.0.0.1', port: server.address().port })
    return request(target, path, opts)
  }
  try {
    await assert.rejects(p.execute(), error => {
      assert.match(error.message, /dashboard OAuth client for tag:homelab-issuer.*HTTP 400/)
      assert.match(error.message, /POST \/api\/v2\/tailnet\/-\/keys/)
      assert.match(error.message, /this credential\.\nChange the tag owner\./)
      assert.match(error.message, /tags[\s\S]*555[\s\S]*test-400/)
      return true
    })
    const raw = readFileSync(p.diagnostics.path, 'utf8')
    assert.match(raw, /Checking GitHub Actions trust for production[\s\S]*test-400/)
    assert.match(p.output.join('\n'), /Revoke your temporary Tailscale API key/)
    assert.doesNotMatch(raw, /NEVER_ECHO|tskey-api-/)
  } finally { p.diagnostics.close() }
})

test('a malformed successful response identifies every failed Tailscale invariant without echoing unrelated credentials', async t => {
  for (const [match, change, expected] of [
    [/device\/node$/, { nodeId: secret }, /device ID does not match/],
    [/keys\/preexisting$/, { subject: secret, audience: secret, scopes: [] }, /subject, scopes, audience differs/],
    [/keys\/ts\d+$/, { keyType: 'auth', tags: [secret], scopes: null }, /type must be client[\s\S]*invalid scopes[\s\S]*Missing tag:homelab-issuer/],
  ]) {
    const p = resumed(t)
    const request = p.request.bind(p)
    p.request = async (target, path, opts) => {
      const result = await request(target, path, opts)
      return target === 'api.tailscale.com' && match.test(path) ? { ...result, ...change } : result
    }
    await assert.rejects(p.execute(), error => {
      assert.match(error.message, expected)
      assert.ok(!error.message.includes(secret))
      return true
    })
  }
})

test('stopping on a policy gap makes no Tailscale writes, explains what is missing and reminds the owner to revoke', async t => {
  const p = new Providers(t)
  p.decline = 'Apply these Tailscale changes'
  await assert.rejects(p.execute('init', { staging: true }), { exit: 130 })
  assert.deepEqual(p.keys, {})
  assert.match(p.output.join('\n'), /tag:backup-staging/)
  assert.ok(!p.writes.includes('policy'))
  assert.match(p.output.join('\n'), /Revoke your temporary Tailscale API key/)
})

test('enrollment requests one tag, detects old rules and requires the identity tag only with SSO', async t => {
  for (const sso of [false, true]) {
    const p = new Providers(t)
    p.repoVars.LAB_SSO = String(sso)
    p.policy = '{"tagOwners":{"tag:homelab-test":["autogroup:admin"]},"grants":[]}'
    p.decline = 'Apply these Tailscale changes'
    await assert.rejects(p.execute(), { exit: 130 })
    assert.match(p.output.join('\n'), /Update tag:homelab-test.*Add tag:homelab-test/)
    assert.equal(p.output.join('\n').includes('tag:homelab-idp'), sso)
    assert.deepEqual(p.keys, {})
    assert.ok(!p.writes.some(w => ['policy','settings','preferences'].includes(w)))
  }
})

test('an HTTPS rejection retains a long nested message, operation, request ID, status and timing, with no credentials', async t => {
  const { io, dir } = setup(t)
  const host = 'test.example'
  const { key, chain } = pair(dir, host)
  const expected = 'The requested tag was rejected.\n' + 'more details '.repeat(900) + 'End of message'
  const server = createServer({ key: readFileSync(key), cert: readFileSync(chain) }, (req, res) => {
    res.writeHead(req.url === '/bad-json' ? 200 : 400, { 'X-Request-Id': 'trace-test' })
    if (req.url === '/bad-json') return res.end('{"access_token":"NEVER_ECHO",')
    res.end(JSON.stringify({ message: expected, details: [{ reason: 'owners missing', field: 'tagOwners' }],
      errors: [{ message: 'bad token ' + secret }], key: 'NEVER_DISPLAY_THIS', profile: { name: 'do not print' } }))
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const opts = { bearer: secret, ca: readFileSync(chain, 'utf8'), address: '127.0.0.1', port: server.address().port,
    reason: 'Create dashboard client for tag:homelab-issuer.', method: 'POST' }
  await assert.rejects(io.request(host, '/keys?private=not-public', opts), error => {
    assert.ok(error.message.includes(expected))
    assert.match(error.message, /dashboard.*400[\s\S]+owners missing/)
    assert.doesNotMatch(error.message, /NEVER_|not-public|do not print/)
    return true
  })
  await assert.rejects(io.request(host, '/bad-json', opts), /invalid JSON/)
  const file = io.diagnostics.path
  const raw = readFileSync(file, 'utf8')
  assert.doesNotMatch(raw, /NEVER_|not-public|do not print/)
  const failures = latestLog(join(dir, 'logs')).events.filter(e => e.event === 'failure')
  assert.equal(failures.length, 2)
  assert.equal(failures[0].requestId, 'trace-test')
  assert.ok(failures[0].ms >= 0)
  assert.equal(failures[0].status, 400)
  assert.ok(failures[0].message.includes(expected))
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600)
})

test('full child stderr, exit, cause and timeout survive. Command data, stdout and environment stay private', async t => {
  const { io, dir } = setup(t)
  await io.run('node', ['-e', 'console.log("private stdout")'])
  assert.match(readFileSync(io.diagnostics.path, 'utf8'), /"event":"exit"/)
  const script = "process.stdin.resume(); console.log('sensitive stdout'); console.error('line one\\nline two', process.env.CLIENT_SECRET, 'tskey-api-test-secret'); process.exitCode = 7"
  await assert.rejects(io.run('node', ['-e', script, 'argument-should-stay-private'],
    { data: 'input-should-stay-private', env: { CLIENT_SECRET: secret }, reason: 'Command failed' }), /exit 7\nline one\nline two/)
  await assert.rejects(io.run('node', ['-e', 'setTimeout(() => {},5000)'], { timeout: 0.1 }), /ETIMEDOUT/)
  const cause = new Error('underlying failure')
  const text = io.diagnostics.describe(new Error('outer error', { cause }), true)
  assert.match(text, /outer error[\s\S]*underlying failure/)
  const raw = readFileSync(io.diagnostics.path, 'utf8')
  assert.match(raw, /line one\\nline two/)
  assert.doesNotMatch(raw, /NEVER_ECHO|should-stay-private|private stdout|sensitive stdout|tskey-api|process.stdin/)
})

test('1Password profile errors keep the cause and hide profile paths in terminal and local diagnostics', async t => {
  const { io, dir } = setup(t)
  const reason = 'No accounts configured for use with 1Password CLI.'
  for (const env of [
    { OP_CONFIG_DIR: '/tmp/PRIVATE_PROFILE/empty profile' },
    { HOME: '/Users/PRIVATE_PROFILE' },
    { USERPROFILE: 'C:\\Users\\PRIVATE_PROFILE' },
  ]) {
    const folder = Object.values(env)[0]
    io.runChild = async () => {
      throw Object.assign(new Error('hidden command'), { code: 1,
        stderr: reason + '\n' + folder + '/config\n' + folder.replaceAll('\\', '/') + '/config\n' + JSON.stringify(folder) })
    }
    await assert.rejects(io.run('op', ['user', 'get', '--me', '--format=json'], { env, failure: opAccessError }), error => {
      assert.match(error.message, /cannot see an account from this terminal/)
      assert.ok(error.message.includes(reason))
      assert.match(error.message, /\[redacted\]\/config/)
      assert.doesNotMatch(error.message, /PRIVATE_PROFILE/)
      return true
    })
  }
  assert.doesNotMatch(JSON.stringify(io.diagnostics.failures), /PRIVATE_PROFILE/)
  const log = latestLog(join(dir, 'logs'))
  assert.doesNotMatch(JSON.stringify(log), /PRIVATE_PROFILE/)
  assert.equal(log.events.filter(e => e.event === 'failure' && e.message.includes(reason)).length, 3)
})

test('a broken input pipe keeps the provider rejection as well as the underlying OS error', async t => {
  const { io } = setup(t)
  io.runChild = async () => {
    throw Object.assign(new Error('hidden argv'), { code: 8, stderr: 'Write was rejected by the vault',
      inputError: Object.assign(new Error('write failed'), { code: 'EPIPE' }) })
  }
  await assert.rejects(io.run('op', ['item', 'create'], { data: secret }),
    /exit 8\nWrite was rejected by the vault\nCould not finish sending input.*EPIPE.*write failed/)
  assert.doesNotMatch(readFileSync(io.diagnostics.path, 'utf8'), /hidden argv|NEVER_ECHO/)
})

test('concurrent reads retain both failures, including an error that arrives after the first rejection', async t => {
  const { io } = setup(t)
  const second = new Promise((_, reject) => setTimeout(() => reject(new Error('second host timed out')), 25))
  await assert.rejects(allReads([Promise.reject(new Stop('first host malformed')), second]), error => {
    assert.match(io.diagnostics.describe(error), /first host malformed[\s\S]*second host timed out/)
    return true
  })
})

test('a failed GitHub dispatch retains structured stdout, stderr and the original code with no blind retry', async t => {
  const { io } = setup(t)
  let calls = 0
  io.runChild = async () => {
    calls++
    throw Object.assign(new Error('hidden argv'), { code: 1, stderr: 'gh: HTTP 422',
      stdout: JSON.stringify({ errors: [{ field: 'receipt', message: 'required field missing' }], input: secret }) })
  }
  await assert.rejects(new GitHub(io, 'owner/lab').dispatch('credentials', {}), { code: 'unconfirmed' })
  assert.equal(calls, 1)
  const raw = readFileSync(io.diagnostics.path, 'utf8')
  assert.match(raw, /exit 1[\s\S]*HTTP 422[\s\S]*receipt[\s\S]*required field missing/)
  assert.doesNotMatch(raw, /NEVER_ECHO|hidden argv/)
})

test('Cloudflare envelopes with successful process exit keep nested errors including the API code', async t => {
  const { io } = setup(t)
  io.runChild = async () => JSON.stringify({ success: false, result: { value: secret },
    errors: [{ code: 1234, message: 'bad policy', error_chain: [{ message: 'wrong zone ' + secret }] }] })
  await assert.rejects(cf(io, ['accounts', 'tokens', 'create']), /1234[\s\S]*bad policy[\s\S]*wrong zone/)
  assert.doesNotMatch(readFileSync(io.diagnostics.path, 'utf8'), /NEVER_ECHO/)
})

test('private logging failures cannot replace the original error', t => {
  const { dir } = setup(t)
  const file = join(dir, 'ordinary-file')
  writeFileSync(file, 'untouched')
  const trace = new Diagnostics()
  trace.start('init', 'test', file)
  trace.failure('operation', 'real error')
  assert.match(trace.problem, /Could not write/)
  assert.equal(readFileSync(file, 'utf8'), 'untouched')
  assert.match(trace.failures[0], /real error/)
})

test('the installed entry point returns one JSON diagnostic, and logs replays the file without contacting providers', t => {
  const { dir } = setup(t)
  const bin = fileURLToPath(new URL('../dist/main.mjs', import.meta.url))
  const run = (...args) => {
    const out = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd: dir, encoding: 'utf8',
      env: { ...childEnv('node'), HOMELAB_OPERATIONS_TOKEN: secret, HOMELAB_LOG_DIR: dir } })
    assert.equal(out.stderr, '')
    assert.doesNotMatch(out.stdout, /NEVER_ECHO/)
    return JSON.parse(out.stdout)
  }
  const result = run('health')
  assert.equal(result.ok, false)
  assert.match(result.error.message, /explicitly/)
  const log = run('logs')
  assert.equal(log.data.path, result.diagnostics.file)
  assert.equal(log.data.events[0].command, 'health')
  assert.match(log.data.events.at(-2).message, /explicitly/)
  assert.deepEqual([log.data.events.at(-1).event, log.data.events.at(-1).exit], ['finish', 1])
  assert.equal(log.data.events[0].id, result.diagnostics.id)
  assert.ok(log.data.path.endsWith(result.diagnostics.id + '.jsonl'))
  writeFileSync(log.data.path, '{"message":"NEVER_ECHO', { flag: 'a' })
  const partial = run('logs')
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.data.events, log.data.events)
  assert.match(partial.data.issues[0], /invalid diagnostic record on line/)
  assert.deepEqual(readdirSync(dir).filter(name => name !== 'logs'), [log.data.path.split(/[\\/]/).at(-1)])
})

test('logs reads only matching R2 keys and the requested attempt using the owner profile, without touching the vault', async t => {
  const p = new Providers(t)
  await p.execute()
  const args = { repo: p.repo, run: '1', attempt: '1', r2: true, 'allow-providers': true }
  const run = p.run.bind(p)
  const fetched = []
  p.run = (tool, argv, opts) => {
    assert.notEqual(tool, 'op')
    if (tool !== 'cf' || argv[1] !== 'objects') return run(tool, argv, opts)
    assert.equal(opts.env.CLOUDFLARE_ACCOUNT_ID, p.envs.production.variables.CLOUDFLARE_ACCOUNT_ID)
    if (argv[2] === 'list') {
      const prefix = argv[argv.indexOf('--prefix') + 1]
      assert.ok(prefix.includes('1-1'))
      const trial = prefix === 'diagnostics/1-1/' ? ['trial-events.json', 'gen-2-connect-1.json',
        'gen-3-network-2.json', 'gen-1-secret-1.json', 'gen-1-register-2.json.bak'] : []
      return JSON.stringify(['0', '', 'deploy.log', 'job-save.json', 'wrong/other.json', '../deploy.log', 'nodes.log?password', ...trial]
        .map(suffix => ({ key: prefix + suffix })).concat([{ key: 'production/example/terraform.tfstate' }]))
    }
    assert.equal(argv[2], 'get')
    fetched.push(argv[3])
    return 'Permission denied\nsecret=hidden'
  }
  const before = p.snapshot()
  const result = await logs(p, args)
  assert.equal(result.exit, 0, result.text)
  assert.deepEqual(fetched, ['diagnostics/1-1/deploy.log', 'diagnostics/1-1/trial-events.json',
    'diagnostics/1-1/gen-2-connect-1.json', 'diagnostics/jobs/1-1/job-save.json', 'diagnostics/capacity/1-1'])
  assert.match(result.text, /Permission denied/)
  assert.doesNotMatch(JSON.stringify(result), /hidden/)
  assert.deepEqual(p.snapshot(), before)
  p.envs.production.variables.CLOUDFLARE_ACCOUNT_ID = 'b'.repeat(32)
  const mismatch = await logs(p, args)
  assert.equal(mismatch.exit, 1)
  assert.equal(fetched.length, 5)
  await assert.rejects(logs(p, { ...args, attempt: '../1' }), Stop)
  await assert.rejects(logs(p, { ...args, run: undefined }), Stop)
})

test('logs correlates a private lab failure with the failed workflow step and never dispatches a job', async t => {
  const io = new IO()
  io.nonInteractive = true
  io.json = true
  const previous = process.env
  process.env = childEnv('node')
  t.after(() => { process.env = previous })
  const vault = 'v'.repeat(26), recovery = 'r'.repeat(26)
  const variables = { LAB_DOMAIN: 'example.test', OP_VAULT: 'lab', RECOVERY_VAULT_ID: recovery }
  const args = { run: '15', repo: 'owner/lab', lab: true, 'allow-providers': true, 'allow-vaults': true }
  io.run = async (tool, argv) => {
    if (tool === 'op') {
      if (argv[0] === 'read') return secret
      return JSON.stringify({ title: 'homelab-setup', vault: { id: vault }, fields: [{ label: 'receipts', value: JSON.stringify({
        target: { repo: args.repo, domain: 'example.test' }, binding: { lab: vault, recovery },
      }) }] })
    }
    if (argv[0] === 'run') {
      assert.deepEqual(argv, ['run', 'view', '15', '--repo', args.repo, '--attempt', '2', '--log-failed'])
      return 'HTTP 422 missing permission. Authorization: Bearer ghp_NeverSaveThis'
    }
    assert.equal(argv[6], 'GET')
    const path = argv[7]
    if (path.endsWith('/runs/15')) return '{"id":15,"name":"Deploy","run_attempt":2,"conclusion":"failure"}'
    if (path.includes('/attempts/2/jobs?')) return JSON.stringify({ total_count: 1,
      jobs: [{ name: 'deploy', conclusion: 'failure', steps: [{ name: 'Commission dashboard', conclusion: 'failure' }] }] })
    if (path.endsWith('/LAB_DOMAIN')) return JSON.stringify({ value: variables.LAB_DOMAIN })
    return JSON.stringify({ total_count: 3, variables: Object.entries(variables).map(([name, value]) => ({ name, value })) })
  }
  io.request = async (host, path, opts) => {
    assert.equal(path, '/diagnostics')
    assert.equal(opts.bearer, secret)
    return { events: [{ run: '15', message: 'Private cause' }, { run: '16', message: 'Unrelated' }] }
  }
  await assert.rejects(logs(io, { ...args, run: '/invalid' }), Stop)
  const result = await logs(io, args)
  assert.match(result.text, /Commission dashboard/)
  assert.match(result.text, /Private cause/)
  assert.match(result.data.run.log, /HTTP 422 missing permission/)
  assert.doesNotMatch(result.text, /Unrelated|NEVER_ECHO|NeverSaveThis/)
  io.request = async () => { throw new Error('Worker unavailable') }
  const partial = await logs(io, args)
  assert.equal(partial.exit, 1)
  assert.match(partial.text, /HTTP 422 missing permission/)
  assert.match(partial.text, /Worker unavailable/)
  await assert.rejects(logs(io, { ...args, 'allow-vaults': false }), { code: 'input_required' })
})
