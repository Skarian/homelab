import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkRequest, checkHttp } from './contracts/check.mjs'
import { Cloudflare } from '../dist/setup/cloudflare.mjs'
import { Stop } from '../dist/io.mjs'
import { Providers, account, id, zone } from './providers.mjs'

test('the fake cannot echo an invalid dashboard grant back as a successful setup', async t => {
  const p = new Providers(t)
  p.partialLab()
  const send = p.request.bind(p)
  let corrupt = true
  p.request = (host, path, opts) => {
    if (corrupt && host === 'api.tailscale.com' && opts.data?.keyType === 'client') {
      assert.deepEqual(opts.data.tags, ['tag:homelab-issuer'])
      assert.deepEqual(opts.data.scopes, ['auth_keys'])
      return send(host, path, { ...opts, data: { ...opts.data, scopes: [] } })
    }
    return send(host, path, opts)
  }
  await assert.rejects(p.execute(), /Tailscale requires a scope/)
  assert.equal(p.jobs.length, 0)
  assert.deepEqual(Object.values(p.keys).map(k => k.keyType), ['federated'])
  corrupt = false
  await p.execute()
  await p.proof()
  assert.equal(Object.keys(p.keys).length, 2)
  const before = p.snapshot()
  await p.execute()
  assert.deepEqual(p.snapshot(), before)
})

test('Tailscale rejects wrong tags, excess privileges, bad descriptions and unbound identities', () => {
  const post = data => checkRequest('tailscale', 'POST', '/tailnet/-/keys', data)
  const good = { keyType: 'client', description: 'homelab-appliances-1234567890abcdef',
    scopes: ['auth_keys'], tags: ['tag:homelab-issuer'] }
  post(good)
  for (const patch of [{ tags: [] }, { tags: ['tag:homelab-pdm'] }, { scopes: ['all'] },
    { description: 'a'.repeat(51) }, { keyType: 'oauth' }, { tag: 'wrong' }, { tags: 'tag:ci' }])
    assert.throws(() => post({ ...good, ...patch }), assert.AssertionError)
  const federation = { ...good, keyType: 'federated', description: 'homelab-production-lab',
    tags: ['tag:ci'], issuer: 'https://token.actions.githubusercontent.com', subject: 'repo:owner/lab:environment:production' }
  post(federation)
  assert.throws(() => post({ ...federation, subject: 'repo:owner/lab:*' }))
  assert.throws(() => checkRequest('tailscale', 'GET', '/tailnet/-/keys?all=maybe'), /boolean/)
  assert.throws(() => checkRequest('tailscale', 'POST', '/tailnet/-/key', good), /Undeclared/)
})

test('GitHub request fields and dispatch inputs agree with the API and both workflows', () => {
  const repo = '/repos/owner/lab'
  const send = (file, inputs) => checkRequest('github', 'POST', repo + '/actions/workflows/' + file + '.yml/dispatches',
    { ref: 'main', inputs })
  const inputs = { target: 'production', ticket: 'synthetic', receipt: 'attempt', command: 'a'.repeat(12) }
  send('credentials', inputs)
  assert.throws(() => send('credentials', { ...inputs, target: 'other' }), /Invalid choice/)
  assert.throws(() => send('credentials', { ...inputs, extra: true }), /Unknown workflow input/)
  assert.throws(() => send('credentials', { target: 'staging', command: inputs.command }), /Missing workflow input/)
  assert.throws(() => send('credentials', { ...inputs, command: undefined }))
  assert.throws(() => send('deploy', { check_dispatch: 'false', trial: '', command: inputs.command }), /skip every job/)
  assert.throws(() => checkRequest('github', 'PUT', repo + '/environments/production',
    { deployment_branch_policy: { protected_branches: 'false', custom_branch_policies: true } }), /boolean/)
  assert.throws(() => checkRequest('github', 'POST', repo + '/actions/variables', { name: 'LAB_DOMAIN' }), /value/)
  assert.throws(() => checkRequest('github', 'GET', repo + '/actions/runs/undefined'), /integer/)
})

test('Cloudflare rejects out-of-range page sizes and incorrect policy, record and bucket bodies', () => {
  const tokens = '/accounts/' + account + '/tokens'
  assert.throws(() => checkRequest('cloudflare', 'GET', tokens + '?per_page=100'), /per_page.*<= 50/)
  assert.throws(() => checkRequest('cloudflare', 'GET', tokens + '/' + 'x'.repeat(33)), /token_id/)
  assert.throws(() => checkRequest('cloudflare', 'POST', tokens, {
    name: 'setup', policies: [{ effect: 'allow', resources: { account: '*' }, permission_groups: [{}] }],
  }), /required property 'id'/)
  assert.throws(() => checkRequest('cloudflare', 'POST', '/zones/' + zone + '/dns_records',
    { name: 'test.example', type: 'A', ttl: 5 }), /ttl/)
  assert.throws(() => checkRequest('cloudflare', 'POST', '/accounts/' + account + '/r2/buckets',
    { name: 'BAD' }), /pattern/)
})

test('Drive and OAuth exchanges reject misplaced tokens, missing fields and malformed metadata', () => {
  const options = { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    data: 'grant_type=refresh_token&client_id=one&client_secret=two&refresh_token=three' }
  const request = opts => checkHttp('oauth2.googleapis.com', '/token', opts)
  request(options)
  assert.throws(() => request({ ...options, data: options.data.replace('three', '') }), /Empty OAuth field/)
  assert.throws(() => request({ ...options, headers: { 'Content-Type': 'application/json' } }))
  assert.throws(() => checkHttp('oauth2.googleapis.com', '/tokeninfo', { ...options, bearer: 'token' }), /Authorization/)
  assert.throws(() => checkRequest('drive', 'GET', '/drive/v3/about?access_token=fake'), /additional/)
  assert.throws(() => checkRequest('drive', 'POST', '/drive/v3/files', { name: 'test', appProperties: { lab: 3 } }), /string/)
})

test('Cloudflare finds an interrupted issuance on page two and refuses ambiguous or incomplete scans', async t => {
  const p = new Providers(t)
  for (let i = 1; i <= 51; i++) p.tokens[id(i)] = { id: id(i), name: 'existing-' + i }
  const cloud = new Cloudflare(p, account, zone)
  assert.equal(await cloud.lookup('existing-51'), id(51))
  p.tokens[id(51)].name = 'existing-1'
  await assert.rejects(cloud.lookup('existing-1'), /Duplicate Cloudflare token names/)
  const first = Object.values(p.tokens).slice(0, 50)
  p.run = () => JSON.stringify(first)
  await assert.rejects(cloud.lookup('missing'), /repeated Cloudflare token page/)
  p.run = () => JSON.stringify({ result: [], result_info: { page: 1, total_pages: 2 } })
  await assert.rejects(cloud.lookup('missing'), /Incomplete Cloudflare page/)
  assert.deepEqual(p.writes, [])
})

// Inject a bad provider response *after* the operation, including a token that
// was actually issued. A new run must reuse or explicitly reclaim the reservation.
for (const [label, target, bad, message] of [
  ['GitHub', 'actions/variables', { variables: undefined }, /GitHub.*variables/],
  ['Cloudflare R2', 'r2 buckets list', { buckets: null }, /Cloudflare bucket list|R2 bucket list/],
  ['Cloudflare issuance', 'accounts tokens create', { value: undefined }, /Cloudflare.*token/],
  ['Cloudflare scope', 'accounts tokens get', { policies: null }, /Cloudflare.*scope/],
  ['Tailscale discovery', '/api/v2/tailnet/-/keys?all=true', { keys: [null] }, /Tailscale.*credential list/],
  ['Tailscale OAuth', '/api/v2/oauth/token', { access_token: {} }, /Tailscale.*access token/],
  ['Drive', '/drive/v3/about', { user: {} }, /Missing Google Drive account identity/],
]) test(label + ' reports malformed success, recovers, and leaves one credential per purpose', async t => {
  const lab = new Providers(t)
  const mutate = (where, result) => where === target ? { ...result, ...bad } : result
  const github = lab.github.bind(lab), cf = lab.cf.bind(lab), http = lab.request.bind(lab)
  lab.github = (...args) => mutate(args[0], github(...args))
  lab.cf = (args, env) => mutate(args.slice(0, 3).join(' '), cf(args, env))
  lab.request = async (host, path, opts) => mutate(path.split('?fields=')[0], await http(host, path, opts))
  await assert.rejects(lab.execute(), error => {
    assert.ok(error instanceof Stop, error.message)
    assert.match(error.message, message)
    return true
  })
  assert.ok(!lab.jobs.some(job => job.conclusion === 'success'))
  assert.deepEqual(lab.secrets, {})
  lab.github = github
  lab.cf = cf
  lab.request = http
  lab.consent = 0
  await lab.execute()
  await lab.proof()
  assert.equal(Object.keys(lab.tokens).length, 4)
  assert.equal(Object.keys(lab.keys).length, 3)
  const before = lab.snapshot()
  await lab.execute()
  assert.deepEqual(lab.snapshot(), before)
})
