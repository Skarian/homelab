import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, test } from 'vitest'
import { checkDispatch, tick } from '../src/health.js'

const session = fn => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), fn)
const ops = 'test-operations', admin = 'deploy-test-token'
const call = (method, path, token, body) => exports.default.fetch('https://lab.test/' + path, {
  method, headers: { Authorization: 'Bearer ' + token }, body: JSON.stringify(body),
})
const toggle = enabled => call('PUT', 'alerts', ops, { enabled })
const status = async () => (await call('GET', 'alerts', ops)).json()
const normal = { storage: 10, metadata: 5, diskErrors: 0, updates: 7, security: 0 }
const report = async (body, generation = 1, name = 'first') => {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode([admin, 'report', name, generation].join(':')))
  const key = [...new Uint8Array(hash)].map(n => n.toString(16).padStart(2, '0')).join('')
  return call('POST', 'report/' + name, key, body)
}
const backup = async result => {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(admin + ':vm-backup:first:1'))
  const token = new Uint8Array(hash).toHex()
  const response = await exports.default.fetch('https://lab.test/backup/first', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: result,
  })
  expect(response.status).toBe(200)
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
    store.env.MONITORING = 'true'
    store.env.ALERT_TO = 'test@example.invalid'
    store.kv.delete('monitor')
    store.kv.put('host:first', { state: 'verified', generation: 1 })
  })
})

// Pretend that each unready platform VM has been so for longer.
const later = (minutes = 15) => session(store => {
  const state = store.kv.get('monitor')
  for (const id of Object.keys(state.down)) state.down[id] -= minutes * 60_000
  store.kv.put('monitor', state)
})

test('host error reports are scoped, private and do not refresh a failed heartbeat', async () => {
  const diagnostic = { invocation: 'a'.repeat(32), message: 'Could not read package lists', run: 'malicious' }
  expect((await report(normal)).status).toBe(200)
  const last = (await status()).reports.first.at
  expect((await report({ collectionFailed: true, diagnostic }, 2)).status).toBe(401)
  for (let i = 0; i < 2; i++) expect((await report({ collectionFailed: true, diagnostic })).status).toBe(200)
  expect((await status()).reports.first).toMatchObject({ at: last, collectionFailures: 2 })
  expect(JSON.stringify(await status())).not.toContain(diagnostic.message)
  await session(store => {
    const host = store.kv.get('host:first')
    store.kv.put('host:first', { ...host, backup: { kind: 'vm' } })
  })
  await backup(JSON.stringify({ result: 'failed', points: [], diagnostic: { ...diagnostic, message: 'VM 302 upload failed' } }))
  const { events } = await (await call('GET', 'diagnostics', admin)).json()
  const rows = events.filter(event => event.invocation === diagnostic.invocation)
  expect(rows).toHaveLength(2)
  expect(rows.find(row => row.action === 'Host health')).toMatchObject({ message: diagnostic.message, host: 'first', generation: 1 })
  expect(rows.find(row => row.action === 'VM backup')).toMatchObject({ message: 'VM 302 upload failed', host: 'first' })
  expect(JSON.stringify(rows)).not.toContain('malicious')
  expect(JSON.stringify(await status())).not.toContain('VM 302')
  expect(await (await call('GET', 'history', ops)).text()).not.toContain('VM 302')
})

test('invalid authenticated host data reports every bad measurement without reflecting values', async () => {
  const previous = (await status()).reports.first
  const response = await report({ ...normal, storage: 'private-reading', security: -5 })
  expect(response.status).toBe(400)
  const message = (await response.json()).error
  expect(message).toContain('storage, security')
  const { events } = await (await call('GET', 'diagnostics', admin)).json()
  expect(events.at(-1)).toMatchObject({ id: response.headers.get('X-Homelab-Error'), host: 'first', generation: 1, message })
  expect(JSON.stringify(events)).not.toContain('private-reading')
  expect((await status()).reports.first).toEqual(previous)
})

test('operations sees only current, verified connection details and never the enrollment record', async () => {
  await session(store => {
    store.env.DOMAIN = 'lab.test'
    store.env.HOSTS = JSON.stringify({ first: { generation: 1 }, second: { generation: 2 }, third: { generation: 1 } })
    for (const name of ['first', 'second', 'third', 'retired']) {
      store.kv.put('host:' + name, { name, generation: 1, state: name === 'third' ? 'joined' : 'verified',
        address: '100.64.0.1', ca: 'public CA', macs: ['private'], host_keys: 'private', secret: 'private' })
    }
  })
  for (const token of ['', 'wrong', admin]) expect((await call('GET', 'inventory', token)).status).toBe(401)
  const response = await call('GET', 'inventory', ops)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  expect(await response.json()).toEqual({ domain: 'lab.test', hosts: [
    { name: 'first', generation: 1, state: 'verified', address: '100.64.0.1', ca: 'public CA' },
    { name: 'second', generation: 2, state: 'pending' },
    { name: 'third', generation: 1, state: 'joined' },
  ] })
  expect((await call('GET', 'hosts', ops)).status).toBe(401)
  // A lab can list its hosts and history without turning monitoring on.
  await session(store => { store.env.MONITORING = 'false' })
  for (const path of ['inventory', 'history']) {
    expect((await call('GET', path, ops)).status).toBe(200)
    expect((await call('GET', path, 'wrong')).status).toBe(401)
  }
  await session(store => { delete store.env.OPERATIONS_TOKEN })
  for (const path of ['inventory', 'history'])
    expect((await call('GET', path, 'undefined')).status).toBe(401)
})

test('background storage failures survive retry until a successful pass', async () => {
  expect((await report({ ...normal, spareScan: 'private' })).status).toBe(400)
  for (const [spareScan, open] of [['pending', false], ['failed', true], ['pending', true],
    [undefined, true], ['ok', false], ['unknown', true]]) {
    expect((await report({ ...normal, spareScan })).status).toBe(200)
    expect((await status()).active.includes('first/spare-scan')).toBe(open)
  }
})

test('the scheduled Worker sends one fleet incident and recovery to a local mail sink', async ({ onTestFinished }) => {
  const nodes = ['first', 'second', 'third', 'fourth', 'fifth']
  // The test runtime resolves the handler directly. Failures reject its promise.
  const scheduled = () => exports.default.scheduled({ cron: '*/5 * * * *' })
  const inbox = () => session(store => store.kv.get('test-inbox') ?? [])
  onTestFinished(() => session(store => {
    delete store.env.FAKE_GITHUB
    delete store.env.MAIL
    store.kv.delete('test-inbox')
    for (const name of nodes.slice(1)) store.kv.delete('host:' + name)
  }))
  await session(store => {
    store.env.FAKE_GITHUB = '1'
    store.env.HOSTS = JSON.stringify(Object.fromEntries(nodes.map(name => [name, { generation: 1 }])))
    for (const name of nodes) store.kv.put('host:' + name, { generation: 1, state: 'verified' })
    store.env.MAIL = {
      send: async message => store.kv.put('test-inbox', [...(store.kv.get('test-inbox') ?? []), message]),
    }
  })
  for (const name of nodes) {
    const response = await report({ ...normal, metadata: name === 'fifth' ? 92 : 5 }, 1, name)
    expect(response.status).toBe(200)
  }
  await scheduled()
  expect((await status()).jobs.dispatch).toMatchObject({ ok: true, run: '1' })
  expect(await inbox()).toEqual([])
  expect((await toggle(true)).status).toBe(200)
  await scheduled()
  await scheduled()
  const envelope = { from: 'alerts@lab.test', to: 'test@example.invalid', subject: 'Home Lab status' }
  expect(await inbox()).toEqual([{ ...envelope, text: 'Alert fifth/metadata' }])
  await report(normal, 1, 'fifth')
  await scheduled()
  await scheduled()
  expect(await inbox()).toEqual([
    { ...envelope, text: 'Alert fifth/metadata' },
    { ...envelope, text: 'Recovered fifth/metadata' },
  ])
  expect((await status()).active).toEqual([])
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
  expect((await report({ ...normal, lastBackup: Date.now() + 60000 })).status).toBe(200)
  expect((await status()).backups).toEqual({})
  expect((await report({ ...normal, diskUnknown: 2, note: 'not stored' })).status).toBe(200)
  expect((await status()).reports.first.diskUnknown).toBe(2)
  expect((await status()).reports.first).not.toHaveProperty('note')
})

test('PBS maintenance alerts survive retries, a successful VM backup and missing samples', async () => {
  const healthy = { ready: true, updates: 0, security: 0, expires: null }
  const sample = jobs => report({ ...normal, appliances: { backup: jobs && { ...healthy, ...jobs } } })
  const at = new Date().toISOString()
  await session(store => store.kv.put('host:first', {
    state: 'verified', generation: 1, backup: { kind: 'vm', at, lastSuccess: at },
  }))
  await toggle(true)
  await sample({ verify: 'pending', gc: 'pending' })
  expect(await deliver()).toEqual([])
  await sample({ verify: 'failed', gc: 'ok', log: 'private detail' })
  expect(await deliver()).toEqual(['Alert first/backup/verify'])
  expect(JSON.stringify(await status())).not.toContain('private detail')
  await backup('success')
  expect(await deliver()).toEqual([])
  await sample({ verify: 'pending', gc: 'overdue' })
  expect(await deliver()).toEqual(['Alert first/backup/gc'])
  await sample(null)
  expect(await deliver()).toEqual([])
  await later()
  expect(await deliver()).toEqual(['Alert first/backup/offline'])
  await sample({})
  expect(await deliver()).toEqual(['Recovered first/backup/offline'])
  await sample({ verify: 'unknown', gc: 'failed' })
  expect(await deliver()).toEqual([])
  await sample({ verify: 'ok', gc: 'ok' })
  expect(await deliver()).toEqual(['Recovered first/backup/verify\nRecovered first/backup/gc'])
  for (const bad of [{ verify: 'ok' }, { gc: 'ok', verify: 'private' }])
    expect((await sample(bad)).status).toBe(400)
})

test('a platform VM that is being set up or restarted alerts only after 15 minutes', async () => {
  const healthy = { ready: true, updates: 0, security: 0, expires: Math.floor(Date.now() / 1000) + 90 * 86400 }
  const send = management => report({ ...normal, appliances: { management } })
  const active = async () => (await status()).active
  // The first report sees the certificate that came with the VM.
  for (let i = 0; i < 2; i++) {
    await send({ ...healthy, ready: false, expires: 0 })
    await later(14)
    expect(await active()).toEqual([])
    await send(healthy)
    expect(await active()).toEqual([])
  }
  await send(null)
  await later(8)
  await send({ ...healthy, ready: false, expires: 0 })
  await later(8)
  expect(await active()).toEqual(['first/management/offline', 'first/management/certificate'])
  await send(healthy)
  expect(await active()).toEqual([])
})

test('platform summaries expose only health, and stopped machines cannot clear earlier incidents', async () => {
  const healthy = { ready: true, updates: 2, security: 0, expires: Math.floor(Date.now() / 1000) + 90 * 86400 }
  const send = (management, backup = healthy) => report({ ...normal, appliances: { management, backup } })
  await toggle(true)
  expect((await send({ ...healthy, extra: 'private detail', security: 1, expires: 0 })).status).toBe(200)
  expect(JSON.stringify(await status())).not.toContain('private detail')
  expect(await deliver()).toEqual(['Alert first/management/security\nAlert first/management/certificate'])
  await send({ ...healthy, ready: false, security: 1, expires: null })
  await later()
  expect(await deliver()).toEqual(['Alert first/management/offline'])
  await send(null)
  expect(await deliver()).toEqual([])
  await report(normal)
  await later()
  expect(await deliver()).toEqual(['Alert first/backup/offline'])
  await send(healthy, { ...healthy, ready: false })
  expect((await status()).active).toEqual(['first/backup/offline'])
  await send(healthy)
  expect((await status()).active).toEqual([])
  expect((await deliver())[0]).toContain('Recovered first/backup/offline')
  await send({ ...healthy, expires: Math.floor(Date.now() / 1000) + 13 * 86400, updates: null, security: null })
  expect((await status()).active).toEqual(['first/management/updates-unknown', 'first/management/certificate'])
  await report({ ...normal, appliances: {} })
  expect((await status()).active).toEqual([])
  for (const appliances of [null, [], { personal: healthy }, { backup: 'private' },
    { management: { ...healthy, expires: 'bad' } }, { backup: { ...healthy, updates: -1 } }])
    expect((await report({ ...normal, appliances })).status).toBe(400)
})

test('six months without pushes still check dispatch, backup age, alerts and recovery', async () => {
  await toggle(true)
  const day = 86400_000, start = Date.now()
  await session(async store => {
    const sent = []
    let checks = 0, backups = 0, now
    store.dispatchDeploy = async (reason, check) => {
      expect(reason).toBe('dispatch check')
      expect(check).toBe(true)
      checks++
      if (now === start + 70 * day) throw Error('lost response')
      if (now > start + 70 * day && now < start + 71 * day) return { dispatch_failed: true }
      return { run: checks, expires: start + (now < start + 71 * day ? 75 : 365) * day }
    }
    try {
      // Deliver heartbeats but skip three nights. Never run a GitHub maintenance job.
      for (let h = 0; h <= 183 * 24; h += 6) {
        now = start + h * day / 24
        const state = store.kv.get('monitor')
        state.reports.first = { ...normal, generation: 1, at: now }
        store.kv.put('monitor', state)
        if (h % 24 === 0 && (h < 100 * 24 || h >= 103 * 24)) {
          backups++
          const at = new Date(now).toISOString()
          store.kv.put('host:first', { state: 'verified', generation: 1, backup: { kind: 'vm', lastSuccess: at, at } })
        }
        await checkDispatch(store, now)
        await tick(store, now, async message => sent.push(...message.text.split('\n').map(row => row.split(' ').slice(0, 2).join(' '))))
      }
      expect(checks).toBe(31)
      expect(backups).toBe(181)
      expect(sent).toEqual(['Alert maintenance/overdue', 'Alert dispatch/expiring', 'Alert dispatch/failed',
        'Recovered dispatch/failed', 'Recovered dispatch/expiring', 'Alert first/backup-overdue', 'Recovered first/backup-overdue'])
      const final = store.kv.get('monitor')
      expect(final.backups.first.lastSuccess).toBe(new Date(now).toISOString())
      expect(final.jobs.dispatch.lastSuccess).toBe(start + 183 * day)
    } finally {
      delete store.dispatchDeploy
    }
  })
})

test('rotating the credential bypasses the interval without exposing a verifier', async () => {
  const stamp = Date.now()
  await session(async store => {
    let calls = 0
    store.dispatchDeploy = async () => ({ run: ++calls })
    try {
      store.env.GITHUB_TOKEN = 'short-lived'
      await checkDispatch(store, stamp)
      await checkDispatch(store, stamp + 1)
      expect(calls).toBe(1)
      store.env.GITHUB_TOKEN = 'renewed'
      await checkDispatch(store, stamp + 2)
      expect(calls).toBe(2)
    } finally {
      delete store.env.GITHUB_TOKEN
      delete store.dispatchDeploy
    }
  })
  expect((await status()).jobs.dispatch.run).toBe('2')
  expect(await status()).not.toHaveProperty('dispatchIdentity')
  expect(await (await call('GET', 'export', admin)).json()).not.toHaveProperty('monitor')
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
  await session(store => {
    const when = new Date(now - 29 * hour).toISOString()
    store.kv.put('host:first', { generation: 1, state: 'verified', backup: { kind: 'vm', at: when, lastSuccess: when } })
  })
  await report(normal)
  expect(await deliver(now)).toEqual([])
  expect(await deliver(now + hour / 2)).toEqual(['Alert first/offline'])
  expect(await deliver(now + 2 * hour)).toEqual(['Alert first/backup-overdue'])
  expect(await deliver(now + 183 * 24 * hour)).toEqual(['Alert maintenance/overdue'])
  expect(await deliver(now + 184 * 24 * hour)).toEqual([])
  expect((await report(normal)).status).toBe(200)
  await backup('success')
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
  await call('POST', 'verified/first', admin, { commit: 'c1', backups: 'vm' })
  await toggle(true)
  await backup('exit-code')
  await report({ ...normal, storage: 93, security: 2, diskErrors: 1, failed: false, lastBackup: Date.now() })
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
  await call('POST', 'event/deployment', admin, { ok: false, run: '12345' })
  expect((await status()).jobs.deployment.run).toBe('23456')
})

test('a backup callback clears its own incidents while the PBS guest agent is offline', async () => {
  const old = new Date(Date.now() - 32 * 3600_000).toISOString()
  await session(store => store.kv.put('host:first', {
    state: 'verified', generation: 1, backup: { kind: 'vm', at: old, lastSuccess: old },
  }))
  await toggle(true)
  await backup('failure')
  await report({ ...normal, appliances: { backup: null } })
  await later()
  await deliver()
  await backup('success')
  const recovered = await deliver()
  expect(recovered).toEqual(['Recovered first/backup-failed\nRecovered first/backup-overdue'])
  expect((await status()).active).toEqual(['first/backup/offline'])
})

test('a failed backup stays overdue despite heartbeats or repeated failures', async () => {
  await toggle(true)
  const old = new Date(Date.now() - 32 * 3600_000).toISOString()
  await session(store => store.kv.put('host:first', {
    state: 'verified', generation: 1, backup: { kind: 'vm', at: old, lastSuccess: old },
  }))
  await backup('failure')
  await backup('failure')
  await report(normal)
  const current = await status()
  expect(current.active).toEqual(['first/backup-failed', 'first/backup-overdue'])
  expect(current.backups.first.lastSuccess).toBe(old)
  await backup('success')
  expect((await status()).active).toEqual([])
})

test('reenrollment, a stalled install and removal do not mail false recoveries', async () => {
  const now = Date.now()
  await toggle(true)
  await report({ ...normal, diskErrors: 1 })
  expect(await deliver()).toEqual(['Alert first/disk'])
  await session(store => {
    store.env.HOSTS = '{"first":{"generation":2}}'
    store.kv.put('host:first', { state: 'answered', generation: 2 })
  })
  expect(await deliver(now)).toEqual([])
  expect(await deliver(now + 16 * 60_000)).toEqual(['Alert first/enrollment'])
  expect((await report(normal)).status).toBe(401)
  await session(store => { store.env.HOSTS = '{}' })
  expect(await deliver()).toEqual([])
  expect((await status()).reports).toEqual({})
})

test('unknown update data cannot clear security issues, opt-out blocks old secrets', async () => {
  await toggle(true)
  await report({ ...normal, security: 1 })
  await report({ ...normal, updates: null, security: null })
  expect((await status()).active).toEqual(['first/updates-unknown', 'first/security'])
  await session(store => { store.env.MONITORING = 'false' })
  expect((await report(normal)).status).toBe(401)
  expect((await call('GET', 'alerts', ops)).status).toBe(409)
  expect(await deliver()).toEqual([])
})

test('repeated collection failures raise an incident until the next complete report', async () => {
  const failed = { collectionFailed: true, diagnostic: { message: 'pvesh timed out' } }
  const active = async () => (await status()).active.includes('first/collection')
  await report(normal)
  await report(failed)
  expect(await active()).toBe(false)
  await report(failed)
  expect(await active()).toBe(true)
  await report(normal)
  expect(await active()).toBe(false)
  // A host that never managed a report is not healthy either.
  await session(store => store.kv.delete('monitor'))
  for (let i = 0; i < 2; i++) await report(failed)
  expect(await active()).toBe(true)
  expect((await report({ ...failed, diagnostic: { message: ' ' } })).status).toBe(400)
})

test('a collection error that could not be saved is not confirmed', async () => {
  await session(store => {
    store.savedKv = store.kv
    store.kv = new Proxy(store.kv, { get: (kv, name) => (...args) => {
      if (name === 'put' && args[0].startsWith('diag:')) throw new Error('storage full')
      return kv[name](...args)
    } })
  })
  try {
    const response = await report({ collectionFailed: true, diagnostic: { message: 'unsaved ' + crypto.randomUUID() } })
    expect(response.status).toBe(503)
    expect((await status()).reports.first.collectionFailures).toBe(1)
  } finally { await session(store => { store.kv = store.savedKv; delete store.savedKv }) }
})

test('workflow events keep an optional attempt and ignore an older one of the same run', async () => {
  const send = body => call('POST', 'event/deployment', admin, { run: '70', ...body })
  expect((await send({ ok: false })).status).toBe(200)
  expect((await status()).jobs.deployment).not.toHaveProperty('attempt')
  expect((await send({ ok: true, attempt: 2 })).status).toBe(200)
  expect(await (await send({ ok: false, attempt: '1' })).text()).toBe('superseded')
  expect((await status()).jobs.deployment).toMatchObject({ ok: true, run: '70', attempt: '2' })
  expect((await send({ ok: false, attempt: 'x' })).status).toBe(400)
})
