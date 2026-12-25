import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, test } from 'vitest'
import { tick } from '../src/health.js'

const session = fn => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), fn)
const ops = 'test-operations', admin = 'deploy-test-token'
const call = (method, path, token, body) => exports.default.fetch('https://lab.test/' + path, {
  method, headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
})
const toggle = enabled => call('PUT', 'alerts', ops, { enabled })
const status = async () => (await call('GET', 'alerts', ops)).json()
const normal = { storage: 10, metadata: 5, diskErrors: 0, updates: 7, security: 0 }
const report = async (body, generation = 1) => {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(admin + ':report:first:' + generation))
  const key = [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join('')
  return call('POST', 'report/first', key, body)
}
const deliver = (now = Date.now(), fail = false) => session(async store => {
  const mails = []
  await tick(store, now, async message => {
    if (fail) throw new Error('outage')
    mails.push(message.text)
  })
  return mails
})

beforeEach(async () => {
  await session(store => {
    store.env.HOSTS = '{"first":{"generation":1}}'
    store.env.OPERATIONS_TOKEN = ops
    store.env.ALERT_TO = 'test@example.invalid'
    store.kv.delete('monitor')
    store.kv.put('host:first', { state: 'verified', generation: 1 })
  })
})

test('separate report, deployment and operator rights, bound to a generation', async () => {
  expect((await call('GET', 'alerts', admin)).status).toBe(401)
  expect((await call('PUT', 'alerts', 'bad', { enabled: true })).status).toBe(401)
  expect((await call('GET', 'hosts', ops)).status).toBe(401)
  expect((await call('POST', 'open', ops)).status).toBe(401)
  expect((await call('POST', 'event/deployment', ops, { ok: true, run: '1' })).status).toBe(401)
  expect((await call('POST', 'report/first', ops, normal)).status).toBe(401)
  expect((await report(normal, 2)).status).toBe(401)
  expect((await report({ ...normal, metadata: 110 })).status).toBe(400)
  expect((await report({ ...normal, diskUnknown: -1 })).status).toBe(400)
  expect((await report({ ...normal, lastBackup: Date.now() + 60000 })).status).toBe(400)
  expect((await report({ ...normal, diskUnknown: 2, note: 'not stored' })).status).toBe(200)
  expect((await status()).reports.first.diskUnknown).toBe(2)
  expect((await status()).reports.first).not.toHaveProperty('note')
})

test('muting keeps history, current incidents survive imports, retries do not duplicate mail', async () => {
  expect((await status()).enabled).toBe(false)
  await report({ ...normal, metadata: 92 })
  expect(await deliver()).toEqual([])
  expect((await status()).history[0].muted).toBe(true)
  await toggle(true)
  expect((await status()).enabled).toBe(true)
  await expect(deliver(Date.now(), true)).rejects.toThrow('outage')
  expect(await deliver()).toEqual(['Alert first/metadata'])
  expect(await deliver()).toEqual([])
  await toggle(false)
  const data = await (await call('GET', 'export', admin)).json()
  expect(data).not.toHaveProperty('monitor')
  await call('POST', 'import', admin, { ...data, monitor: { enabled: true } })
  expect((await status()).enabled).toBe(false)
  await report(normal)
  expect((await status()).history.at(-1)).toMatchObject({ open: false, muted: true })
  expect(await deliver()).toEqual([])
  await toggle(true)
  expect(await deliver()).toEqual(['Recovered first/metadata'])
  expect(await deliver()).toEqual([])
  await session(store => { delete store.env.ALERT_TO })
  expect((await toggle(true)).status).toBe(409)
})

test('missed host reports, actual backup time and a six-month GitHub gap', async () => {
  const hour = 3600_000, now = Date.now()
  await toggle(true)
  await report({ ...normal, lastBackup: now - 29 * hour })
  expect(await deliver(now)).toEqual([])
  expect(await deliver(now + hour / 2)).toEqual(['Alert first/offline'])
  expect(await deliver(now + 2 * hour)).toEqual(['Alert first/backup-overdue'])
  expect(await deliver(now + 183 * 24 * hour)).toEqual(['Alert maintenance/overdue'])
  expect(await deliver(now + 184 * 24 * hour)).toEqual([])
  expect((await report(normal)).status).toBe(400)
  await report({ ...normal, lastBackup: now })
  await call('POST', 'event/maintenance', admin, { ok: true, run: '89' })
  const [mail] = await deliver()
  expect(mail).toContain('Recovered first/offline')
  expect(mail).toContain('Recovered first/backup-overdue')
  expect(mail).toContain('Recovered maintenance/overdue')
})

test('device-key warnings do not depend on the host reporting', async () => {
  const now = Date.now()
  await session(store => store.kv.put('host:first', {
    state: 'verified', generation: 1, device_key_expiry: new Date(now + 86400_000).toISOString(),
  }))
  await toggle(true)
  expect(await deliver(now)).toEqual(['Alert first/device-key'])
  expect(await deliver(now + 20 * 60_000)).toEqual(['Alert first/offline'])
  await report(normal)
  expect(await deliver()).toEqual(['Recovered first/offline'])
  expect((await status()).active).toEqual(['first/device-key'])
})

test('only a successful maintenance review clears an overdue incident', async () => {
  const maintenance = (ok, run) => call('POST', 'event/maintenance', admin, { ok, run })
  await maintenance(true, '1')
  await session(store => {
    const state = store.kv.get('monitor')
    state.jobs.maintenance.lastSuccess -= 36 * 86400_000
    store.kv.put('monitor', state)
  })
  await toggle(true)
  expect((await deliver())[0]).toContain('Alert maintenance/overdue')
  await maintenance(false, '2')
  expect(await deliver()).toEqual(['Alert maintenance/failed https://github.com/example/homelab/actions/runs/2'])
  await maintenance(false, '3')
  expect(await deliver()).toEqual([])
  expect((await status()).active).toContain('maintenance/overdue')
  await maintenance(true, '4')
  expect((await deliver())[0]).toContain('Recovered maintenance/overdue')
  expect((await status()).active).toEqual([])
})

test('failure messages link to the run and health events do not leak enrollment details', async () => {
  await toggle(true)
  await report({ ...normal, storage: 93, security: 2, diskErrors: 1, failed: true, lastBackup: 0 })
  await call('POST', 'event/deployment', admin, { ok: false, run: '12345' })
  const [mail] = await deliver()
  expect(mail).toContain('Alert deployment/failed https://github.com/example/homelab/actions/runs/12345')
  expect(mail).toContain('first/security')
  expect(mail).toContain('first/disk')
  expect(mail).toContain('first/storage')
  expect(mail).toContain('first/backup-failed')
  expect(await deliver()).toEqual([])
  await call('POST', 'event/deployment', admin, { ok: true, run: '23456' })
  expect(await deliver()).toEqual(['Recovered deployment/failed https://github.com/example/homelab/actions/runs/23456'])
})
