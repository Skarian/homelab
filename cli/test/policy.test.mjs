import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { Providers, secret } from './providers.mjs'
import { policyDocument } from '../dist/setup/hujson.mjs'
import { ensurePolicy, planPolicy } from '../dist/setup/policy.mjs'
import { Tailnet } from '../dist/setup/tailnet.mjs'

const owner = 'owner@lab.test'
const sample = `{
  // Save this comment and all the existing rules verbatim
  "tagOwners": {
    "tag:ci": ["person@example.test"], "tag:homelab": ["autogroup:admin" /*,*/],
    "tag:homelab-test": ["autogroup:admin", /* other owner */ ],
    "tag:homelab-pdm": ["tag:other"], "tag:other": [],
  },
  "groups": {"group:friends": ["person@example.test"]},
  "acls": [{"action":"accept","src":["tag:ci"],"dst":["tag:homelab:22,8006"]}],
  "grants": [
    {"src":["owner@lab.test"],"dst":["tag:homelab"],"ip":["tcp:22-23"],"srcPosture":["posture:trusted"]},
    {"src":["tag:homelab"],"dst":["tag:homelab-pbs"],"ip":["443"]} // Don't change this
  ],
  "ssh": [{"src":["owner@lab.test"],"dst":["tag:homelab"],"users":["root"],"action":"check"}],
  "tests": [{"src":"tag:ci","accept":["tag:homelab:8006"]}],
  // "disabled": [1,2,3]
}`

async function setup(t, sso = false) {
  const io = new Providers(t)
  const tenant = await Tailnet.inspect(io)
  tenant.token = 'tskey-api-' + secret
  tenant.sso = sso
  return { io, tenant }
}

test('the reported partial policy is repaired in one review without weakening existing SSH or posture checks', async t => {
  for (const newline of ['\n', '\r\n']) {
    const { io, tenant } = await setup(t)
    io.policy = sample.replaceAll('\n', newline)
    await ensurePolicy(tenant, owner, false)
    const saved = io.policy
    const { policy } = policyDocument(saved)
    for (const line of ['// Save this', "/* other owner */", '// "disabled"', "// Don't change", '/*,*/'])
      assert.ok(saved.includes(line))
    if (newline === '\r\n') assert.doesNotMatch(saved, /(?<!\r)\n/)
    assert.deepEqual(io.writes, ['policy'])
    assert.deepEqual(io.prompts, ['Apply these Tailscale changes?'])
    assert.equal(io.validated, saved)
    assert.deepEqual(policy.tagOwners['tag:ci'], ['person@example.test'])
    for (const name of ['tag:homelab','tag:homelab-test'])
      assert.deepEqual(policy.tagOwners[name], ['autogroup:admin', name])
    assert.deepEqual(policy.tagOwners['tag:homelab-pdm'], ['tag:other','tag:homelab-issuer'])
    assert.deepEqual(policy.tagOwners['tag:homelab-pbs'], ['tag:homelab-issuer'])
    assert.ok(!policy.tagOwners['tag:homelab-idp'] && !policy.tagOwners['tag:backup-staging'])
    assert.equal(policy.ssh[0].action, 'check')
    assert.deepEqual(policy.ssh[1].src, ['tag:ci'])
    assert.equal(policy.ssh.length, 2)
    const extra = policy.grants.slice(2)
    assert.ok(extra.every(g => !g.src.includes('autogroup:member') && !g.src.includes('*') && !g.ip.includes('*')))
    assert.deepEqual(extra.filter(g => g.dst.includes('tag:homelab') && g.src.includes(owner)).map(g => g.ip), [['tcp:8006']])
    assert.ok(!extra.some(g => g.dst.includes('tag:homelab') && g.src.includes('tag:ci')))
    assert.ok(!extra.some(g => g.dst.includes('tag:homelab-pbs') && g.src.includes('tag:homelab')))
    await ensurePolicy(tenant, owner, false)
    assert.equal(io.policy, saved)
    assert.deepEqual(io.writes, ['policy'])
    assert.equal(io.prompts.length, 1)
    assert.doesNotMatch(io.output.join('\n'), /person@example|group:friends|tag:other/)
  }
})

test('appending HuJSON handles empty arrays, inline commas and comments, preserves opaque values and rejects ambiguity', async t => {
  const { tenant } = await setup(t)
  for (const raw of ['{"grants":[]}', '{"acls":[],"tagOwners":{"tag:homelab":[]}}',
    '{"grants":[/*,*/],"other": 900719925474099234567890}', '{"grants":[], // hi\n "tagOwners": { /* no tags */ } }']) {
    const doc = policyDocument(raw)
    await planPolicy(tenant, doc, owner, false)
    const result = doc.render()
    const again = policyDocument(result)
    assert.deepEqual((await planPolicy(tenant, again, owner, false)).changes, [])
    assert.equal(again.render(), result)
    if (raw.includes('900719')) assert.ok(result.includes('900719925474099234567890'))
  }
  for (const text of ['[]', '{bad}', '/* incomplete', '{"ssh":[],"ssh":[]}', '{"a":{"b":1,"b":2}}'])
    assert.throws(() => policyDocument(text), /Tailscale/)
  for (const raw of ['{"grants":null}', '{"grants":[],"tagOwners":[]}', '{"acls":[],"TagOwners":{}}', '{"grants":[],"ssh":{}}'])
    await assert.rejects(planPolicy(tenant, policyDocument(raw), owner, false), /Tailscale/)
})

test('validation failures, stale ETags and external policy owners stop before any write', async t => {
  for (const [kind, reason] of [
    ['semantic', /test\(s\) failed[\s\S]*want Drop[\s\S]*warning detail[\s\S]*check-123/],
    ['syntax', /HTTP 400[\s\S]*bad grant[\s\S]*check-123/],
    ['malformed', /Unexpected policy response/],
    ['gitops', /outside Tailscale/], ['race', /nothing was overwritten/],
    ['absent', /policy version/], ['weak', /policy version/], ['wildcard', /policy version/],
  ]) {
    const { io, tenant } = await setup(t, true)
    io.diagnostics.start('init', 'test', join(io.cwd, 'logs'))
    t.after(() => io.diagnostics.close())
    if (kind === 'absent') delete io.etag
    if (kind === 'weak') io.etag = 'W/"abc"'
    if (kind === 'wildcard') io.etag = '*'
    if (kind === 'gitops') io.features.aclsExternallyManagedOn = true
    const request = io.request.bind(io)
    io.request = async (...args) => {
      const reply = await request(...args)
      if (args[1].endsWith('/validate')) {
        if (kind === 'race') { io.etag = '"other"'; io.policy = '{"grants":[], "ssh":[]}' }
        if (kind === 'malformed') return { status: 200, text: secret }
        if (kind === 'syntax') return { status: 400, text: '{"message":"bad grant"}', context: 'check-123' }
        if (kind === 'semantic') return { status: 200, text: JSON.stringify({ message: 'test(s) failed',
          data: [{ user: secret, errors: ['want Drop'], warnings: ['warning detail'] }] }), context: 'check-123' }
      }
      return reply
    }
    await assert.rejects(ensurePolicy(tenant, owner, false), reason)
    assert.deepEqual(io.writes, [])
    if (kind === 'race') assert.equal(io.policy, '{"grants":[], "ssh":[]}')
    if (io.diagnostics.path) assert.doesNotMatch(readFileSync(io.diagnostics.path, 'utf8'), /NEVER_ECHO|Keep this private note|tskey-api/)
  }
})

test('the write is read back and a different response prevents credential issuance', async t => {
  const io = new Providers(t)
  const request = io.request.bind(io)
  io.request = async (...args) => {
    const reply = await request(...args)
    if (args[1].endsWith('/acl') && args[2].method === 'GET' && io.writes.includes('policy'))
      reply.text = '{"grants":[]}'
    return reply
  }
  await assert.rejects(io.execute(), /differs from the approved/)
  assert.deepEqual(io.keys, {})
})

test('SSO and staging grant only the selected access and repair only missing settings', async t => {
  const { tenant, io } = await setup(t, true)
  io.ask = async question => { assert.match(question, /tester/); return 'tester@lab.test' }
  io.policy = '{"grants":[],"autoApprovers":{"services":{"svc:other":["tag:other"]}}}'
  await ensurePolicy(tenant, owner, true)
  const { policy } = policyDocument(io.policy)
  assert.deepEqual(io.writes, ['policy','preferences','settings'])
  assert.deepEqual(policy.tagOwners['tag:homelab-idp'], ['tag:homelab-issuer'])
  assert.deepEqual(policy.autoApprovers.services['svc:other'], ['tag:other'])
  assert.deepEqual(policy.autoApprovers.services['svc:backup-staging'], ['tag:backup-staging'])
  assert.deepEqual(policy.grants.filter(g => g.dst.includes('svc:backup-staging')).map(g => g.src), [['tester@lab.test']])
  assert.ok(!policy.grants.some(g => g.src.includes('tag:backup-staging')))
  io.preferences.magicDNS = false
  await ensurePolicy(tenant, owner, true)
  assert.deepEqual(io.writes, ['policy','preferences','settings','preferences'])
  await ensurePolicy(tenant, owner, true)
  assert.equal(io.prompts.length, 2)
  io.policy = '{"grants":[{"src":["*"],"dst":["*"],"ip":["*"]}]}'
  await assert.rejects(ensurePolicy(tenant, owner, true), /isolated runner/)
  assert.match(io.output.join('\n'), /broad default/)
})

test('unchanged setups skip the key, explicit review repairs drift and enabling SSO extends one approval', async t => {
  const p = new Providers(t)
  await p.execute()
  const stale = '{"grants":[]}'
  p.policy = stale
  const previous = p.snapshot()
  await p.execute()
  await p.execute('init', { 'review-policy':true, 'dry-run':true })
  assert.deepEqual(p.snapshot(), previous)
  await p.execute('init', { 'review-policy':true })
  assert.notEqual(p.policy, stale)
  assert.equal(p.writes.filter(w => w === 'policy').length, 2)
  assert.equal(p.features.httpsEnabled, false)
  p.repoVars.LAB_SSO = 'true'
  await p.execute()
  assert.equal(p.features.httpsEnabled, true)
  assert.equal(p.preferences.magicDNS, true)
  assert.equal(p.writes.filter(w => w === 'policy').length, 3)
  const latest = p.snapshot()
  await p.execute()
  assert.deepEqual(p.snapshot(), latest)
})

test('only the exact fresh, short-lived personal key is retired after success', async t => {
  const now = Date.now()
  const created = new Date(now - 1000).toISOString(), expires = new Date(now + 86_399_000).toISOString()
  const id = 'abcDEF1CNTRL'
  for (const tweak of [null, { keyType: 'client' }, { id: 'different' }, { invalid: true },
    { created: new Date(now - 7200000).toISOString() }, { expires: new Date(now + 90000000).toISOString() },
    { created: 'wrong' }, { expires: created }]) {
    const { tenant, io } = await setup(t)
    tenant.token = 'tskey-api-' + id + '-synthetic'
    io.keys[id] = { id, keyType: 'api', created, expires, ...tweak }
    await tenant.cleanupKey()
    assert.deepEqual(io.writes, tweak ? [] : ['revoke ' + id])
    assert.equal(!!tenant.token, !!tweak)
  }
})
