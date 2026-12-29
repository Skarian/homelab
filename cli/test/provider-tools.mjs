// CI only. Run real provider programs with synthetic data and an empty profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { readField } from '../dist/vault.mjs'
import { logs } from '../dist/logs.mjs'
import { Providers, account, domain, id, zone } from './providers.mjs'
import { checkRequest } from './contracts/check.mjs'

const { TEST_CF, TEST_RCLONE } = process.env
assert.ok(TEST_CF || TEST_RCLONE, 'Supply the absolute path to a test executable')

function profile(dir) {
  return { HOME: dir, USERPROFILE: dir, APPDATA: dir, LOCALAPPDATA: dir, XDG_CONFIG_HOME: dir,
    SystemRoot: process.env.SystemRoot, TMP: dir, TEMP: dir, TMPDIR: dir, CI: 'true', NO_COLOR: '1' }
}

if (TEST_RCLONE) test('real rclone accepts the setup arguments and stops at browser consent', async t => {
  assert.ok(isAbsolute(TEST_RCLONE))
  const lab = new Providers(t)
  const fake = lab.run.bind(lab)
  let questions = 0
  lab.run = (tool, args, opts) => {
    if (tool === 'rclone') {
      // Stop before opening a browser. Only the test double supplies a token.
      assert.deepEqual(args.slice(0, -1), ['config', 'create', 'gdrive', 'drive', 'scope', 'drive.file', '--config'])
      assert.equal(readFileSync(args.at(-1), 'utf8'), '')
      const result = spawnSync(TEST_RCLONE, [...args, '--non-interactive'], {
        env: { ...profile(lab.cwd), ...opts.env }, cwd: lab.cwd, timeout: 10000, encoding: 'utf8',
      })
      assert.equal(result.status, 0, result.error?.message ?? result.stderr)
      const question = JSON.parse(result.stdout)
      assert.equal(question.Option.Name, 'config_is_local')
      assert.equal(question.Option.Default, true)
      assert.match(readFileSync(args.at(-1), 'utf8'), /^scope = drive\.file\r?$/m)
      // Ask rclone how it would authorize on a machine without a browser.
      // This proves its effective client and scope, including the env overrides.
      const remote = spawnSync(TEST_RCLONE, ['config', 'update', 'gdrive', '--config', args.at(-1),
        '--non-interactive', '--continue', '--state', question.State, '--result', 'false'], {
        env: { ...profile(lab.cwd), ...opts.env }, cwd: lab.cwd, timeout: 10000, encoding: 'utf8',
      })
      assert.equal(remote.status, 0, remote.error?.message ?? remote.stderr)
      const token = JSON.parse(remote.stdout).Option
      assert.equal(token.Name, 'config_token')
      const auth = /rclone authorize "drive" "([\w-]+)"/.exec(token.Help)
      assert.ok(auth)
      assert.deepEqual(JSON.parse(Buffer.from(auth[1], 'base64url')), {
        client_id: opts.env.RCLONE_CONFIG_GDRIVE_CLIENT_ID,
        client_secret: opts.env.RCLONE_CONFIG_GDRIVE_CLIENT_SECRET,
        scope: 'drive.file',
      })
      questions++
    }
    return fake(tool, args, opts)
  }
  await lab.execute()
  await lab.execute()
  assert.equal(questions, 2)
})

if (TEST_RCLONE) test('real rclone completes local OAuth callbacks during setup and rotation', async t => {
  const lab = new Providers(t)
  const fixture = fileURLToPath(new URL('./drive-consent.mjs', import.meta.url))
  const fake = lab.run.bind(lab)
  lab.run = (tool, args, opts) => {
    if (tool !== 'rclone') return fake(tool, args, opts)
    const result = spawnSync(process.execPath, [fixture, TEST_RCLONE, ...args], {
      env: { ...profile(lab.cwd), ...opts.env }, cwd: lab.cwd, encoding: 'utf8', timeout: 15000,
    })
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    return ''
  }
  const config = join(lab.cwd, 'synthetic.conf')
  function inspect(item) {
    const value = readField(item, 'rclone-config')
    writeFileSync(config, value, { mode: 0o600 })
    const dump = spawnSync(TEST_RCLONE, ['config', 'dump', '--config', config], {
      env: profile(lab.cwd), cwd: lab.cwd, timeout: 10000, encoding: 'utf8',
    })
    assert.equal(dump.status, 0, dump.error?.message ?? dump.stderr)
    const parsed = JSON.parse(dump.stdout)
    assert.deepEqual(Object.keys(parsed), ['gdrive'])
    const { type, client_id, client_secret, scope, token, ...other } = parsed.gdrive
    assert.equal(type, 'drive')
    assert.equal(scope, 'drive.file')
    assert.deepEqual(other, {})
    const { refresh_token: refresh, access_token } = JSON.parse(token)
    assert.equal(access_token, 'fixture')
    assert.ok(refresh)
    // PBS runs on Linux. Check its real reader against both versions of the
    // generated config in CI, using only the synthetic vault.
    if (process.platform === 'linux') {
      const gateway = spawnSync('python3', ['-B', '-c',
        'import gateway,json,sys; print(json.dumps(gateway.drive_identity(sys.stdin.read())))'], {
        cwd: new URL('../../platform/', import.meta.url), input: value, encoding: 'utf8', timeout: 10000,
      })
      assert.equal(gateway.status, 0, gateway.error?.message ?? gateway.stderr)
      assert.deepEqual(JSON.parse(gateway.stdout), { type, client_id, client_secret, scope, refresh })
    }
    return { client_id, client_secret, refresh }
  }
  const inspectAll = () => [lab.item(0, 'vm-backup'), lab.item(0, 'backup'), lab.item(2, 'backup')].map(inspect)
  await lab.execute('init', { staging: true })
  const before = inspectAll()
  assert.equal(new Set(before.map(g => g.client_id)).size, 3)
  assert.equal(before[2].client_id, lab.envs.staging.variables.STAGING_DRIVE_CLIENT_ID)
  await lab.rotate(['drive'], { staging: true })
  const after = inspectAll()
  for (const [i, next] of after.entries()) {
    assert.equal(next.client_id, before[i].client_id)
    assert.equal(next.client_secret, before[i].client_secret)
    assert.notEqual(next.refresh, before[i].refresh)
  }
})

// The pinned cf program parses the real argv and serializes every request.
// Replace only fetch. Node's permission model also denies network and children.
function installFixture() {
  if (process.permission.has('net')) throw new Error('Expected offline execution')
  globalThis.fetch = async (input, init) => {
    console.error(JSON.stringify([init?.method ?? input.method ?? 'GET', String(input.url ?? input), init?.body]))
    if (process.env.LOG_TEXT) return new Response(process.env.LOG_TEXT, { headers: { 'Content-Type': 'application/octet-stream' } })
    return Response.json(JSON.parse(process.env.FIXTURE_RESPONSE))
  }
}

if (TEST_CF) test('real cf sends the intended requests for setup, staging and rotation', async t => {
  assert.ok(isAbsolute(TEST_CF) && process.allowedNodeEnvironmentFlags.has('--allow-net'))
  const lab = new Providers(t)
  const fake = lab.run.bind(lab)
  const requests = new Set()
  const pages = new Set()
  for (let i = 1000; i < 1050; i++) lab.tokens[id(i)] = { id: id(i), name: 'existing-' + i }
  const hook = 'data:text/javascript,' + encodeURIComponent('(' + installFixture.toString() + ')()')
  lab.run = (tool, args, opts) => {
    if (tool !== 'cf') return fake(tool, args, opts)
    const objects = args[0] === 'r2' && args[1] === 'objects'
    const reply = args[0] === 'auth' ? { email: 'owner@example.test' } : objects
      ? (args.includes('diagnostics/1-1/') ? [{ key: 'diagnostics/1-1/deploy.log' }] : [])
      : JSON.parse(fake(tool, args, opts))
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + lab.cwd,
      '--import', hook, TEST_CF, ...args], {
      cwd: lab.cwd, timeout: 10000, encoding: 'utf8',
      env: { ...profile(lab.cwd), ...opts.env, CLOUDFLARE_API_TOKEN: 'f'.repeat(40),
        CLOUDFLARE_TELEMETRY_DISABLED: '1', WRANGLER_SEND_METRICS: 'false',
        ...(objects && args[2] === 'get' && { LOG_TEXT: 'worker failed\nline two' }),
        FIXTURE_RESPONSE: JSON.stringify({ success: true, errors: [], messages: [], result: reply }) },
    })
    assert.equal(result.status, 0, result.stderr)
    const [method, raw, body] = JSON.parse(result.stderr)
    const url = new URL(raw)
    assert.equal(url.origin, 'https://api.cloudflare.com')
    if (!objects) {
      assert.ok(url.pathname.startsWith('/client/v4/'))
      checkRequest('cloudflare', method, url.pathname.slice('/client/v4'.length) + url.search,
        body ? JSON.parse(body) : undefined)
    }
    const path = url.pathname.replace('/client/v4/accounts/' + account + '/', '')
      .replace('/client/v4/zones/' + zone + '/', '').replace(/^\/client\/v4\//, '')
    const route = method + ' ' + decodeURIComponent(path).replace(/^tokens\/[0-9a-f]{32}$/, 'tokens/id')
    if (objects && args[2] === 'list') assert.equal(url.searchParams.get('prefix'), args[args.indexOf('--prefix') + 1])
    requests.add(route)
    if (route === 'GET tokens') {
      assert.equal(url.searchParams.get('per_page'), '50')
      pages.add(url.searchParams.get('page'))
    }
    if (route === 'GET dns_records') assert.equal(url.searchParams.get('name.exact'), 'backup.staging.' + domain)
    if (route === 'POST dns_records') assert.deepEqual(JSON.parse(body), lab.records[0])
    if (route === 'POST r2/buckets') assert.equal(JSON.parse(body).name, reply.name)
    if (route === 'POST tokens') assert.deepEqual(JSON.parse(body), { name: reply.name, policies: reply.policies })
    return result.stdout.trim()
  }
  await lab.execute('init', { staging: true })
  await lab.rotate(['cloudflare'])
  const result = await logs(lab, { repo: lab.repo, run: '1', r2: true, 'allow-providers': true })
  assert.equal(result.exit, 0, result.text)
  assert.equal(result.data.files[0].content, 'worker failed\nline two')
  assert.deepEqual(pages, new Set(['1', '2']))
  assert.deepEqual(requests, new Set(['GET user', 'GET zones', 'GET tokens/permission_groups',
    'GET r2/buckets/homelab-recovery/objects', 'GET r2/buckets/homelab-state/objects',
    'GET r2/buckets/homelab-recovery/objects/diagnostics/1-1/deploy.log',
    'GET r2/buckets', 'POST r2/buckets', 'GET tokens', 'POST tokens', 'GET tokens/id',
    'DELETE tokens/id', 'GET workers/scripts-search', 'GET dns_records', 'POST dns_records']))
})
