// CI only. Run real provider programs with synthetic data and an empty profile.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { test } from 'node:test'
import { Providers, account, domain, zone } from './providers.mjs'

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
      assert.equal(result.status, 0, result.stderr)
      const question = JSON.parse(result.stdout)
      assert.equal(question.Option.Name, 'config_is_local')
      assert.equal(question.Option.Default, true)
      assert.match(readFileSync(args.at(-1), 'utf8'), /^scope = drive\.file\r?$/m)
      questions++
    }
    return fake(tool, args, opts)
  }
  await lab.execute()
  await lab.execute()
  assert.equal(questions, 2)
})

// The pinned cf program parses the real argv and serializes every request.
// Replace only fetch. Node's permission model also denies network and children.
function installFixture() {
  if (process.permission.has('net')) throw new Error('Expected offline execution')
  globalThis.fetch = async (input, init) => {
    console.error(JSON.stringify([init?.method ?? input.method ?? 'GET', String(input.url ?? input), init?.body]))
    return Response.json(JSON.parse(process.env.FIXTURE_RESPONSE))
  }
}

if (TEST_CF) test('real cf sends the intended requests for setup, staging and rotation', async t => {
  assert.ok(isAbsolute(TEST_CF) && process.allowedNodeEnvironmentFlags.has('--allow-net'))
  const lab = new Providers(t)
  const fake = lab.run.bind(lab)
  const requests = new Set()
  const hook = 'data:text/javascript,' + encodeURIComponent('(' + installFixture.toString() + ')()')
  lab.run = (tool, args, opts) => {
    if (tool !== 'cf') return fake(tool, args, opts)
    const reply = args[0] === 'auth' ? { email: 'owner@example.test' } : JSON.parse(fake(tool, args, opts))
    const result = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', '--allow-fs-write=' + lab.cwd,
      '--import', hook, TEST_CF, ...args], {
      cwd: lab.cwd, timeout: 10000, encoding: 'utf8',
      env: { ...profile(lab.cwd), ...opts.env, CLOUDFLARE_API_TOKEN: 'f'.repeat(40),
        CLOUDFLARE_TELEMETRY_DISABLED: '1', WRANGLER_SEND_METRICS: 'false',
        FIXTURE_RESPONSE: JSON.stringify({ success: true, errors: [], messages: [], result: reply }) },
    })
    assert.equal(result.status, 0, result.stderr)
    const [method, raw, body] = JSON.parse(result.stderr)
    const url = new URL(raw)
    assert.equal(url.origin, 'https://api.cloudflare.com')
    const path = url.pathname.replace('/client/v4/accounts/' + account + '/', '')
      .replace('/client/v4/zones/' + zone + '/', '').replace(/^\/client\/v4\//, '')
    const route = method + ' ' + path.replace(/^tokens\/[0-9a-f]{32}$/, 'tokens/id')
    requests.add(route)
    if (route === 'GET dns_records') assert.equal(url.searchParams.get('name.exact'), 'backup.staging.' + domain)
    if (route === 'POST dns_records') assert.deepEqual(JSON.parse(body), lab.records[0])
    if (route === 'POST r2/buckets') assert.equal(JSON.parse(body).name, reply.name)
    if (route === 'POST tokens') assert.deepEqual(JSON.parse(body), { name: reply.name, policies: reply.policies })
    return result.stdout.trim()
  }
  await lab.execute('init', { staging: true })
  await lab.rotate(['cloudflare'])
  assert.deepEqual(requests, new Set(['GET user', 'GET zones', 'GET tokens/permission_groups',
    'GET r2/buckets', 'POST r2/buckets', 'GET tokens', 'POST tokens', 'GET tokens/id',
    'DELETE tokens/id', 'GET workers/scripts-search', 'GET dns_records', 'POST dns_records']))
})
