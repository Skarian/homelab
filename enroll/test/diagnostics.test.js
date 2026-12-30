import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, test, vi } from 'vitest'
import { record } from '../src/diagnostics.js'

const admin = 'deploy-test-token'
const session = fn => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), fn)
const call = (path, token = admin, body) => exports.default.fetch('https://lab.test/' + path, {
  method: body ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token }, body: body && JSON.stringify(body),
})
const read = async () => (await (await call('diagnostics')).json()).events

beforeEach(async () => {
  await session(store => {
    store.env.OPERATIONS_TOKEN = 'test-operations'
    store.memory.faults.clear()
    for (const [key] of store.kv.list({ prefix: 'diag:' })) store.kv.delete(key)
  })
})

test('malformed input is distinct from a failed business rule and never echoes a request fragment', async () => {
  for (const path of ['restore/claim', 'verified/first', 'power/first', 'import']) {
    const response = await exports.default.fetch('https://lab.test/' + path, {
      method: 'POST', headers: { Authorization: 'Bearer ' + admin }, body: '{"key":"private-input",oops}',
    })
    expect(response.status).toBe(400)
    expect((await response.json()).error).toContain('Invalid JSON')
    expect(response.headers.get('X-Homelab-Error')).toBeTruthy()
  }
  const wrong = await call('progress', admin, { hosts: 'private-input' })
  expect((await wrong.json()).error).toContain('array of host names')
  expect((await call('verified/first', admin, { commit: 'test' })).status).toBe(409)
  const entries = await read()
  expect(entries).toHaveLength(6)
  expect(entries.at(-1).message).toContain('Host has not joined')
  expect(JSON.stringify(entries)).not.toContain('private-input')
})

test('a refused restore identifies the failed check and run without saving rejected inputs', async () => {
  const id = 'a'.repeat(32)
  expect((await call('restore/claim', 'wrong', { id, run: '19' })).status).toBe(401)
  expect(await read()).toHaveLength(0)
  const response = await call('restore/claim', admin, { id, run: '19', private: 'rejected-data' })
  expect(response.status).toBe(409)
  const error = (await response.json()).error
  expect(error).toContain('not found')
  const [entry] = await read()
  expect(entry).toMatchObject({ id: response.headers.get('X-Homelab-Error'), run: '19', status: 409, message: error })
  expect(JSON.stringify(entry)).not.toContain(id)
  expect(JSON.stringify(entry)).not.toContain('rejected-data')
})

test('only the deployment credential reads and writes workflow failures, outside all snapshots', async () => {
  const body = { action: 'Commission dashboards', run: '12345', attempt: '2', job: 'deploy', commit: 'a'.repeat(40),
    message: 'Remote HTTP 400\nfield tags was rejected\ntoken=NOT_FOR_OUTPUT\nBearer deploy-test-token\ntest-\x1b[31moperations' }
  for (const token of ['', 'test-operations', 'bad']) {
    expect((await call('diagnostics', token)).status).toBe(401)
    expect((await call('diagnostics', token, body)).status).toBe(401)
  }
  for (const bad of [{ token: 'no' }, { run: 'old' }, { job: 'untrusted\n' }, { message: {} }, { action: 'bad\n' }])
    expect((await call('diagnostics', admin, { ...body, ...bad })).status).toBe(400)
  const response = await call('diagnostics', admin, body)
  expect(response.status).toBe(200)
  const { id } = await response.json()
  expect((await call('diagnostics')).headers.get('cache-control')).toBe('no-store')
  const events = await read()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ id, event: 'failure', run: '12345', attempt: '2', worker: 'test-revision',
    message: expect.stringContaining('Remote HTTP 400\nfield tags was rejected') })
  expect(JSON.stringify(events)).not.toMatch(/NOT_FOR_OUTPUT|deploy-test-token|test-operations|31moperations/)
  for (const endpoint of ['export', 'hosts']) expect(await (await call(endpoint)).text()).not.toContain('Remote HTTP')
  await call('import', admin, { 'diag:forged': body })
  expect(await read()).toEqual(events)
})

test('Tailscale error and correlation ID survive the enrollment lock without exposing the key or response to the installer', async () => {
  const nonce = 'private-install'
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce))).toHex()
  await session(store => {
    store.env.FAKE_TAILSCALE = ''
    store.kv.put('nonce:' + hash, 'first')
    store.kv.put('host:first', { name: 'first', state: 'answered', generation: 3 })
  })
  vi.stubGlobal('fetch', vi.fn(async url => url.endsWith('/oauth/token') ? Response.json({ access_token: 'PRIVATE_OAUTH' })
    : Response.json({ message: 'Invalid tag:homelab-issuer', errors: [{ message: 'cannot create keys' }],
      access_token: 'PRIVATE_RESPONSE', details: 'PRIVATE_OAUTH' }, { status: 400, headers: { 'x-request-id': 'abc123' } })))
  try {
    const response = await call('enroll/keys', nonce, { host_keys: 'authorized', disks: [], ca: 'CA' })
    expect(response.status).toBe(502)
    const id = response.headers.get('X-Homelab-Error')
    expect(id).toBeTruthy()
    expect(await response.text()).not.toMatch(/Invalid tag|PRIVATE/)
    const [error] = await read()
    expect(error).toMatchObject({ id, status: 400, host: 'first', generation: 3, 'x-request-id': 'abc123',
      message: expect.stringContaining('Invalid tag:homelab-issuer\ncannot create keys') })
    expect(JSON.stringify(error)).not.toMatch(/PRIVATE|private-install/)
  } finally {
    vi.unstubAllGlobals()
    await session(store => { store.env.FAKE_TAILSCALE = '1' })
  }
})

test('registration refusals retain the precise reason only for the authenticated host', async () => {
  const nonce = 'credential-for-refusal'
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce))).toHex()
  await session(store => {
    store.kv.put('nonce:' + hash, 'first')
    store.kv.put('host:first', { name: 'first', state: 'registered', generation: 4, host_keys: 'saved-key' })
  })
  const body = { host_keys: 'another-key' }
  for (let i = 0; i < 3; i++) expect((await call('enroll/keys', 'unknown-' + i, body)).status).toBe(401)
  expect(await read()).toEqual([expect.objectContaining({ action: 'First boot keys',
    message: 'A machine used an unknown or retired enrollment credential' })])
  const refusal = await call('enroll/keys', nonce, body)
  expect(refusal.status).toBe(409)
  for (const detail of ['connection lost', 'ACL missing', 'ACL missing'])
    expect((await call('enroll/retry', nonce, { phase: 'connect', code: 1, detail })).status).toBe(200)
  const events = await read()
  expect(events).toHaveLength(4)
  expect(events.shift()).not.toHaveProperty('host')
  expect(events[0]).toMatchObject({ status: 409, host: 'first', generation: 4, action: 'First boot keys',
    id: refusal.headers.get('X-Homelab-Error'), message: 'host keys differ from the registered keys' })
  expect(events.slice(1).map(e => e.message)).toEqual(['connection lost', 'ACL missing'])
  expect(events[2].count).toBe(2)
  expect(JSON.stringify(events)).not.toMatch(/credential-for-refusal|saved-key|another-key/)
})

test('malformed recovery data gets a stable reference without the secret parse excerpt', async () => {
  await session(store => {
    store.kv.put('open', true)
    store.env.INSTALL_TOTP = 'A'.repeat(32)
    store.env.HOSTS = JSON.stringify({ example: { generation: 1 } })
    store.env.ROOT_HASHES = 'not-json-private-value'
  })
  const body = { network_interfaces: [{ mac: '52:54:00:00:10:01' }] }
  const a = await call('ready', '', body)
  const b = await call('ready', '', body)
  expect(a.status).toBe(500)
  expect(a.headers.get('X-Homelab-Error')).toBe(b.headers.get('X-Homelab-Error'))
  const events = await read()
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({ id: a.headers.get('X-Homelab-Error'), message: 'Malformed ROOT_HASHES JSON' })
  expect(JSON.stringify(events)).not.toContain('not-json-private-value')
})

test('GitHub validation errors, request ID and retry interval reach the private history', async () => {
  vi.stubGlobal('fetch', async () => Response.json({ message: 'Invalid input', errors: [{ field: 'trial', code: 'unknown' }] },
    { status: 422, headers: { 'X-GitHub-Request-Id': 'trace', 'Retry-After': '60' } }))
  try {
    await session(async store => {
      store.env.GITHUB_TOKEN = 'fixture-gh'
      try { expect(await store.dispatchDeploy('dispatch check', true)).toEqual({ dispatch_failed: true }) }
      finally { delete store.env.GITHUB_TOKEN }
    })
    const [error] = await read()
    expect(error).toMatchObject({ status: 422, 'x-github-request-id': 'trace', 'retry-after': '60' })
    expect(error.message).toMatch(/Invalid input[\s\S]*trial[\s\S]*unknown/)
  } finally { vi.unstubAllGlobals() }
})

test('private history keeps full large errors, orders simultaneous entries and explicitly signals the storage limit', async () => {
  await session(store => {
    for (let i = 0; i < 101; ++i) record(store, 'Diagnosis', 'rejected ' + i)
    record(store, 'Large error', 'First' + '🚨'.repeat(50000) + 'Last')
  })
  const events = await read()
  expect(events).toHaveLength(100)
  expect(events[0].message).toBe('rejected 2')
  expect(events.at(-1).message).toBe('First' + '🚨'.repeat(50000) + 'Last')
  const response = await call('diagnostics', admin, { run: '44', action: 'Large job', message: 'First' + 'x'.repeat(2100000) + 'Last' })
  expect(await response.json()).toMatchObject({ truncated: true })
  expect((await read()).at(-1)).toMatchObject({ truncated: true, message: expect.stringMatching(/^First[\s\S]*Last$/) })
})

test('a retry loop keeps the original error, counts repeats and leaves room for others', async () => {
  const nonce = 'looping-install'
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce))).toHex()
  await session(store => {
    store.kv.put('nonce:' + hash, 'first')
    store.kv.put('host:first', { name: 'first', state: 'registered', generation: 5 })
    record(store, 'Commission dashboards', 'the original error')
  })
  const retry = detail => call('enroll/retry', nonce, { phase: 'connect', code: 22, detail })
  for (let i = 0; i < 60; i++) await retry(`Enrollment HTTP 502 reference ${crypto.randomUUID()} after ${i} ms`)
  let events = await read()
  expect(events.map(e => e.count)).toEqual([undefined, 60])
  expect(events[1].last >= events[1].at).toBe(true)
  // Output that differs every time stays bounded, keeping early causes and the latest.
  for (let i = 0; i < 120; i++) await retry('download speed ' + i)
  events = await read()
  expect(events).toHaveLength(11)
  expect(events[0].message).toBe('the original error')
  expect(events[2].message).toBe('download speed 0')
  expect(events.at(-1).message).toBe('download speed 119')
})

test('a CLI command ID reaches its private errors and request log, and public installer routes cannot set one', async () => {
  const send = (path, id, token = admin) => exports.default.fetch('https://lab.test/' + path, {
    method: 'POST', headers: { Authorization: 'Bearer ' + token, 'X-Homelab-Command': id }, body: '{"hosts":"wrong"}',
  })
  const log = vi.spyOn(console, 'log')
  try {
    await send('progress', '0123456789ab')
    for (const id of ['0123456789AB', '0123456789abc', 'short', '<script>'])
      await send('progress', id)
    await send('enroll/keys', '0123456789ab', 'unknown')
    expect(log).toHaveBeenCalledWith('POST', 'progress', 400, 'command', '0123456789ab')
    expect(log).toHaveBeenCalledWith('POST', 'progress', 400)
  } finally { log.mockRestore() }
  const events = await read()
  expect(events.map(e => [e.command, e.count])).toEqual([['0123456789ab', undefined], [undefined, 4], [undefined, undefined]])
})
