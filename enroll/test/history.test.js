import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, test } from 'vitest'

const session = fn => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), fn)
const ops = 'test-operations', admin = 'deploy-test-token'
const call = (path, token = ops, body) => exports.default.fetch('https://lab.test/' + path, {
  method: body === undefined ? 'GET' : 'POST', headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
})
const job = { source: 'first', snapshot: 'vm/302/2026-12-23T02:32:41Z',
  destination: 'second', generation: 2, target: 402, storage: 'local-lvm' }
const writer = { machine: 'a'.repeat(32), generation: 1 }
const request = async () => (await (await call('request-restore', ops, job)).json()).id
const history = async () => (await call('history')).json()
const claim = id => call('restore/claim', admin, { id, run: '100' })

beforeEach(async () => {
  await session(store => {
    store.env.HOSTS = '{"first":{"generation":1},"second":{"generation":2}}'
    store.env.OPERATIONS_TOKEN = ops
    store.env.MONITORING = 'true'
    for (const [name, generation] of [['first', 1], ['second', 2]])
      store.kv.put('host:' + name, { state: 'verified', name, generation, backup: { kind: 'vm' } })
    store.kv.delete('history')
  })
  expect((await call('writer/first', admin, writer)).status).toBe(200)
})

test('retirement can check the current writer before stopping a VM without exposing its identity', async () => {
  const status = async () => (await (await call('hosts', admin)).json()).hosts.first.backup
  expect(await status()).toEqual({ kind: 'vm', writerReady: true })
  await session(store => { store.env.HOSTS = '{"first":{"generation":2}}' })
  expect((await status()).writerReady).toBe(false)
  await session(store => {
    store.kv.put('host:first', { state: 'verified', name: 'first', generation: 2,
      backup: { kind: 'vm', writerReady: true } })
  })
  expect((await status()).writerReady).toBe(false)
  await session(store => store.kv.delete('writer:first'))
  expect((await status()).writerReady).toBe(false)
})

test('validated partial backup points and retirements share private history without satisfying the timer', async () => {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(admin + ':vm-backup:first:1'))
  const reporter = new Uint8Array(hash).toHex()
  const report = { result: 'failed', points: [job.snapshot], password: 'forbidden' }
  expect((await call('backup/first', reporter, { ...report, points: ['not a snapshot'] })).status).toBe(400)
  expect((await call('backup/first', reporter, report)).status).toBe(200)
  const retirement = { snapshot: job.snapshot, generation: 1, commit: 'b'.repeat(40), run: '789', result: 'prepared' }
  expect((await call('retire/first', reporter, retirement)).status).toBe(401)
  expect((await call('retire/first', admin, retirement)).status).toBe(200)
  expect((await call('history', admin)).status).toBe(401)
  expect((await call('history')).headers.get('cache-control')).toBe('no-store')
  const events = await history()
  expect(events.map(row => row.result)).toEqual(['success', 'failed', 'prepared'])
  expect(JSON.stringify(events)).not.toContain('forbidden')
  expect((await (await call('hosts', admin)).json()).hosts.first.backup.failed).toBe(true)
})

test('only one dispatch can claim, the correct run must finish, and import cannot roll back the claim', async () => {
  expect((await call('request-restore', admin, job)).status).toBe(401)
  expect((await call('writer/first', ops, writer)).status).toBe(401)
  const id = await request()
  expect(id).toMatch(/^[a-f0-9]{32}$/)
  expect((await call('restore/claim', ops, { id, run: '100' })).status).toBe(401)
  const attempts = await Promise.all([claim(id), claim(id)])
  expect(attempts.map(r => r.status).sort()).toEqual([200, 409])
  expect((await attempts.find(r => r.ok).json()).writer).toEqual(writer)
  const records = await (await call('export', admin)).json()
  expect(records.history).toBeUndefined()
  await call('import', admin, { ...records, history: [{ kind: 'restore', id, result: 'requested' }] })
  expect((await claim(id)).status).toBe(409)
  const finish = run => call('restore/finish', admin, { id, run, result: 'isolated' })
  expect((await finish('101')).status).toBe(409)
  expect((await finish('100')).status).toBe(200)
  expect((await finish('100')).status).toBe(409)
  expect((await history())[0]).toMatchObject({ ...job, result: 'isolated', run: '100' })
  expect(JSON.stringify(await history())).not.toContain(writer.machine)
  const next = await request()
  expect((await claim(next)).status).toBe(200)
  expect((await call('restore/finish', admin, { id: next, run: '100', result: 'refused' })).status).toBe(200)
  expect((await history()).find(row => row.id === next)).toMatchObject({ result: 'refused' })
})

test('malformed, platform, same-ID, stale and superseded requests are refused', async () => {
  for (const fields of [{ source: '../' }, { target: 302 }, { target: 9101 }, { target: 9003 }, { target: 1.1 },
    { snapshot: 'vm/9102/2026-12-23T02:32:41Z' }, { storage: 'local --force' }, { snapshot: 'latest' }])
    expect((await call('request-restore', ops, { ...job, ...fields })).status).toBe(400)
  expect((await call('request-restore', ops, { ...job, generation: 3 })).status).toBe(409)
  const expired = await request()
  await session(store => store.kv.put('history', store.kv.get('history').map(row => ({ ...row, at: 1 }))))
  expect((await claim(expired)).status).toBe(409)
  const id = await request()
  await session(store => { store.env.HOSTS = '{"second":{"generation":3}}' })
  expect((await claim(id)).status).toBe(409)
})

test('bulk backup reports cannot evict a pending restore or a retirement record', async () => {
  const id = await request()
  const retirement = { snapshot: job.snapshot, generation: 1, commit: 'b'.repeat(40), run: '789', result: 'deleted' }
  expect((await call('retire/first', admin, retirement)).status).toBe(200)
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(admin + ':vm-backup:first:1'))
  const reporter = new Uint8Array(hash).toHex()
  const points = Array.from({ length: 512 }, (_, i) => `vm/${1000 + i}/2026-12-23T02:32:41Z`)
  for (let i = 0; i < 2; i++) expect((await call('backup/first', reporter, { result: 'success', points })).status).toBe(200)
  const rows = await history()
  expect(rows).toHaveLength(514)
  expect(rows.slice(0, 2).map(row => row.kind)).toEqual(['restore', 'retire'])
  expect((await claim(id)).status).toBe(200)
})
