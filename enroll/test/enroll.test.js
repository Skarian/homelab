import { env, exports } from 'cloudflare:workers'
import { runInDurableObject } from 'cloudflare:test'
import { beforeEach, expect, test, vi } from 'vitest'
import { TOTP } from 'otpauth'
import hosts from './hosts.json' with { type: 'json' }

const call = (method, path, token, body) => exports.default.fetch(`http://enroll.test${path}`, {
  method, headers: { Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
})
const deploy = (method, path, body) => call(method, path, 'deploy-test-token', body)
const a = '52:54:ab:cd:ef:11', b = '52:54:ab:cd:ef:22', c = '52:54:ab:cd:ef:33'
const answer = (mac = a, token = 'usb-test-token', dmi = {}, install_disk = 'a'.repeat(64)) => call('POST', '/answer', token, {
  $schema: { version: '1.0' }, dmi, install_disk, network_interfaces: mac ? [{ link: 'enp1s0', mac }] : [],
})
const rootHash = '$6$fixture$' + 'x'.repeat(86)
const declare = (hosts, roots = JSON.stringify(Object.fromEntries(Object.entries(hosts)
  .map(([name, { generation }]) => [name, { generation, hash: rootHash }])))) =>
  runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), instance => {
    instance.env.HOSTS = JSON.stringify(hosts)
    instance.env.ROOT_HASHES = roots
  })
const nonceOf = answerText => answerText.match(/first-boot\/([0-9a-f]+)"/)[1]
const keys = (nonce, host_keys = 'ssh-ed25519 AAAAHOST root@enroll-test\n') =>
  call('POST', '/enroll/keys', nonce, { host_keys, ca: 'CA', disks: [] })

beforeEach(async () => {
  await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')),
    store => {
      store.env.INSTALL_TOTP = seed
      store.env.FAKE_GITHUB = '1'
      delete store.env.GITHUB_TOKEN
      delete store.env.TRIAL
      store.kv.delete('code')
    })
  await declare(hosts)
  await deploy('POST', '/import', {})
  await deploy('POST', '/open')
})

const seed = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'
const enableCodes = (secret = seed) => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')),
  store => { store.env.INSTALL_TOTP = secret })
const ready = () => call('POST', '/ready', '', { network_interfaces: [{ mac: a }] })
const authorize = (code, mac = a) =>
  call('POST', '/authorize', code, { network_interfaces: [{ mac }] })

test('public media and a known URL cannot claim a pending host or get a network key', async () => {
  // Even with enrollment open and exactly one eligible machine.
  expect(await (await ready()).text()).toBe('ready')
  const unknown = '0'.repeat(64)
  for (const [method, path] of [['GET', '/hosts'], ['GET', '/export'], ['GET', '/status'],
    ['POST', '/open'], ['POST', '/close'], ['POST', '/import']]) {
    expect((await call(method, path, '', method === 'POST' ? {} : undefined)).status).toBe(401)
  }
  expect((await authorize('')).status).toBe(401)
  expect((await answer(a, unknown)).status).toBe(401)
  expect((await call('GET', '/first-boot/' + unknown, '')).status).toBe(404)
  expect((await keys(unknown)).status).toBe(401)
  expect((await call('POST', '/enroll/joined', unknown, { node_id: '1' })).status).toBe(401)
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual({})

  // Even a real installer code cannot replace the grant or first-boot secret.
  const code = new TOTP({ secret: seed }).generate()
  const grant = await (await authorize(code)).json()
  expect((await answer(a, code)).status).toBe(401)
  const nonce = nonceOf(await (await answer(a, grant.token)).text())
  for (const token of [code, grant.token, unknown]) {
    expect((await call('GET', '/first-boot/' + token, '')).status).toBe(404)
    expect((await keys(token)).status).toBe(401)
    expect((await call('POST', '/enroll/joined', token, { node_id: '1' })).status).toBe(401)
  }
  expect((await (await deploy('GET', '/hosts')).json()).hosts['enroll-test'].state).toBe('answered')
  expect((await keys(nonce)).status).toBe(200)
})

test('only a correct code can check GitHub and the check cannot request a deployment', async () => {
  const stub = env.STORE.get(env.STORE.idFromName('enrollment'))
  const requests = []
  const fake = vi.fn(async (url, init) => {
    // Construct the request in workerd before stubbing the network response.
    const request = new Request(url, init)
    requests.push([request.url, await request.json()])
    return Response.json({ workflow_run_id: 123 }, {
      headers: { 'GitHub-Authentication-Token-Expiration': '2027-01-01 06:00:00 UTC' },
    })
  })
  vi.stubGlobal('fetch', fake)
  try {
    await runInDurableObject(stub, store => {
      store.env.FAKE_GITHUB = ''
      store.env.GITHUB_TOKEN = 'test-token'
      store.env.TRIAL = '57-1'
    })
    expect((await ready()).status).toBe(200)
    expect((await authorize('invalid')).status).toBe(401)
    expect(fake).not.toHaveBeenCalled()
    const response = await authorize(new TOTP({ secret: seed }).generate())
    expect(response.status).toBe(200)
    const grant = await response.json()
    expect((await answer(a, grant.token)).status).toBe(200)
    expect(requests).toEqual([['https://api.github.com/repos/example/homelab/actions/workflows/deploy.yml/dispatches',
      { ref: 'main', inputs: { reason: 'dispatch check', trial: '57-1', check_dispatch: 'true' } }]])
    expect(fake.mock.calls[0][1]).toMatchObject({ method: 'POST', redirect: 'manual', signal: expect.any(AbortSignal) })
    await runInDurableObject(stub, store => store.dispatchDeploy('enrolled example'))
    expect(requests[1][1]).toEqual({ ref: 'main', inputs: { reason: 'enrolled example', trial: '57-1' } })
    const probe = await runInDurableObject(stub, store => store.dispatchDeploy('dispatch check', true))
    expect(probe.expires).toBe(Date.UTC(2027, 0, 1, 6))
  } finally {
    vi.unstubAllGlobals()
  }
})

test.each(['absent', 'denied', 'redirected', 'lost', 'malformed'])('a %s dispatch result cannot authorize erasure', async failure => {
  const stub = env.STORE.get(env.STORE.idFromName('enrollment'))
  const code = new TOTP({ secret: seed }).generate()
  const fake = vi.fn(async () => {
    if (failure === 'lost') throw Error('no reply')
    if (failure === 'denied') return new Response(null, { status: 403 })
    if (failure === 'redirected') return Response.redirect('https://other.invalid/', 307)
    return Response.json({ workflow_run_id: null })
  })
  vi.stubGlobal('fetch', fake)
  try {
    await runInDurableObject(stub, store => {
      store.env.FAKE_GITHUB = ''
      store.env.GITHUB_TOKEN = failure === 'absent' ? '' : 'test-token'
      store.kv.put('grant', { until: Date.now() + 60_000 })
    })
    expect((await authorize(code)).status).toBe(424)
    expect((await authorize(code)).status).toBe(401)
    expect(fake).toHaveBeenCalledTimes(failure === 'absent' ? 0 : 1)
    await runInDurableObject(stub, store => {
      expect(store.kv.get('grant')).toBeUndefined()
      expect(store.kv.get('host:enroll-test')).toBeUndefined()
    })
  } finally {
    vi.unstubAllGlobals()
  }
})

test('enrollment closing between ready and the code is distinct from a failed dispatch', async () => {
  expect((await ready()).status).toBe(200)
  await deploy('POST', '/import', {})
  const code = new TOTP({ secret: seed }).generate()
  expect((await authorize(code)).status).toBe(503)
  await deploy('POST', '/open')
  expect((await authorize(code)).status).toBe(200)
})

test('closing enrollment invalidates unspent grants, preserves replay checks and permits first boot', async () => {
  const code = new TOTP({ secret: seed }).generate()
  const { token } = await (await authorize(code)).json()
  expect((await call('POST', '/close', token)).status).toBe(401)
  expect(await (await deploy('POST', '/close')).json()).toEqual({ open: false })
  expect((await ready()).status).toBe(503)
  expect((await answer(a, token)).status).toBe(503)
  await deploy('POST', '/open')
  expect((await answer(a, token)).status).toBe(401)
  expect((await authorize(code)).status).toBe(401)
  const nonce = nonceOf(await (await claim()).text())
  await deploy('POST', '/close')
  expect((await keys(nonce)).status).toBe(200)
})

test('misconfigured installer codes refuse readiness and legacy USB access', async () => {
  for (const secret of [null, '', '123456', '0'.repeat(32)]) {
    await enableCodes(secret)
    expect((await ready()).status).toBe(500)
    expect((await answer()).status).toBe(500)
  }
  await enableCodes()
  expect((await ready()).status).toBe(200)
})

test('boot before Git reveals only readiness and cannot use up attempts', async () => {
  await declare({})
  expect((await ready()).status).toBe(409)
  const code = new TOTP({ secret: seed }).generate()
  for (let i = 0; i < 6; i++) expect((await authorize(code)).status).toBe(409)
  await declare(hosts)
  expect(await (await ready()).text()).toBe('ready')
  const grant = await (await authorize(code)).json()
  expect((await answer(a, grant.token)).status).toBe(200)
  expect((await ready()).status).toBe(409)
})

test('a verified recovery hash for this generation must still exist when erase is confirmed', async () => {
  const code = new TOTP({ secret: seed }).generate()
  for (const invalid of [null, '{', '{}', '[]',
    JSON.stringify({ 'enroll-test': { generation: 1, hash: '!' } }),
    JSON.stringify({ 'enroll-test': { generation: 2, hash: rootHash } })]) {
    await declare(hosts, invalid)
    expect((await ready()).status).toBe(500)
    expect((await authorize(code)).status).toBe(500)
  }
  await declare(hosts)
  const grant = await (await authorize(code)).json()
  expect(JSON.stringify(grant)).not.toContain(rootHash)
  await declare(hosts, '{}')
  expect((await answer(a, grant.token)).status).toBe(500)
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual({})
  await declare(hosts)
  const body = await (await answer(a, grant.token)).text()
  expect(body).toContain(`root-password-hashed = "!${rootHash}"`)
  for (const path of ['/hosts', '/export'])
    expect(await (await deploy('GET', path)).text()).not.toContain(rootHash)
})

test('one code previews a target without claiming it and permits one matching install', async () => {
  expect((await answer()).status).toBe(401)
  const code = new TOTP({ secret: seed }).generate()
  const replies = await Promise.all([authorize(code), authorize(code)])
  expect(replies.map(r => r.status).sort()).toEqual([200, 401])
  const grant = await replies.find(r => r.ok).json()
  expect(grant).toMatchObject({ name: 'enroll-test', generation: 1 })
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual({})
  expect((await answer(b, grant.token)).status).toBe(409)
  await declare({ 'enroll-test': { generation: 2 } })
  expect((await answer(a, grant.token)).status).toBe(409)
  await declare(hosts)
  const results = await Promise.all([answer(a, grant.token), answer(a, grant.token)])
  expect(results.map(r => r.status).sort()).toEqual([200, 401])
})

test('failed codes share a limit across machines without claiming the host', async () => {
  for (let i = 0; i < 4; i++) expect((await authorize('wrong')).status).toBe(401)
  expect((await authorize('wrong', b)).status).toBe(429)
  expect((await ready()).status).toBe(429)
  expect((await authorize(new TOTP({ secret: seed }).generate(), b)).status).toBe(429)
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual({})
  expect((await call('POST', '/open', 'wrong')).status).toBe(401)
  expect((await authorize('wrong')).status).toBe(429)
  expect((await deploy('POST', '/open')).status).toBe(200)
  expect((await ready()).status).toBe(200)
  const grant = await (await authorize(new TOTP({ secret: seed }).generate())).json()
  expect(grant.generation).toBe(1)
  expect((await answer(a, grant.token)).status).toBe(200)
})

test('an expired or restored grant cannot install and importing older records cannot reset replay protection', async () => {
  const code = new TOTP({ secret: seed }).generate()
  const { token } = await (await authorize(code)).json()
  expect(await (await deploy('GET', '/export')).json()).not.toHaveProperty('grant')
  await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')),
    store => store.kv.put('grant', { ...store.kv.get('grant'), until: 0 }))
  expect((await answer(a, token)).status).toBe(401)
  await deploy('POST', '/import', { code: { counter: 1 } })
  await deploy('POST', '/open')
  expect((await authorize(code)).status).toBe(401)
  expect((await answer(a, token)).status).toBe(401)
})

const refusal = (...macs) => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')),
  store => store.target((macs.length ? macs : [a]).map(mac => ({ mac }))))

async function claim(mac = a, dmi = {}) {
  await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), store => store.kv.delete('code'))
  const preview = await authorize(new TOTP({ secret: seed }).generate(), mac)
  if (!preview.ok) return preview
  return answer(mac, (await preview.json()).token, dmi)
}

test('missing or restored records keep installs closed until a person opens enrollment', async () => {
  await deploy('POST', '/import', {})
  expect((await claim()).status).toBe(503)
  await deploy('POST', '/open')
  expect((await claim()).status).toBe(200)
  const backup = await (await deploy('GET', '/export')).json()
  await deploy('POST', '/import', backup)
  expect((await claim()).status).toBe(503)
  await deploy('POST', '/open')
  expect((await refusal()).status).toBe(409)
})

test('an install grant, usable MAC and explicit generation are required to claim a name', async () => {
  expect((await answer(a, 'wrong')).status).toBe(401)
  expect((await authorize('wrong', 'not-a-mac')).status).toBe(409)
  for (const mac of ['', 'not-a-mac', '00:00:00:00:00:00', 'ff:ff:ff:ff:ff:ff']) {
    expect((await refusal(mac)).status).toBe(422)
  }
  await declare({ 'enroll-test': {} })
  expect((await refusal()).status).toBe(422)
  expect((await call('GET', '/hosts', 'usb-test-token')).status).toBe(401)
  expect((await (await deploy('GET', '/hosts')).json()).worker_commit).toBe('test-revision')
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual({})
})

test('a machine with no service tag claims the name and gets the disk-selection placeholder', async () => {
  const response = await claim()
  expect(response.status).toBe(200)
  const body = await response.text()
  expect(body).toContain('filter.DEVNAME = "__OS_DISK__"')
  expect(body).toContain('fqdn = "enroll-test.lab.test"')
  expect(body).toContain('mailto = "root@lab.test"')
  expect(body).not.toContain(seed)
  const { hosts } = await (await deploy('GET', '/hosts')).json()
  expect(hosts['enroll-test']).toMatchObject({ name: 'enroll-test', macs: [a], dmi: {}, generation: 1 })
})

test('a static network stays static even if inventory changes before first boot', async () => {
  const network = { mac: a, cidr: '192.168.1.2/24', gateway: '192.168.1.1', dns: '192.168.1.1' }
  await declare({ 'enroll-test': { generation: 1, network } })
  const body = await (await claim()).text()
  expect(body).toContain('source = "from-answer"')
  await declare(hosts)
  expect(await (await call('GET', `/first-boot/${nonceOf(body)}`)).text()).toContain('if false &&')
})

test('two new machines cannot consume the same reservation, and a retry cannot reinstall', async () => {
  const code = new TOTP({ secret: seed }).generate()
  const replies = await Promise.all([authorize(code, a), authorize(code, b)])
  expect(replies.map(r => r.status).sort()).toEqual([200, 401])
  const mac = replies[0].ok ? a : b
  const { token } = await replies.find(r => r.ok).json()
  expect((await answer(mac, token)).status).toBe(200)
  const { hosts } = await (await deploy('GET', '/hosts')).json()
  expect((await refusal(hosts['enroll-test'].macs[0])).status).toBe(409)
})

test('an existing or retired machine never takes a new pending name', async () => {
  await claim(a)
  await declare({ ...hosts, second: { generation: 1 } })
  expect((await refusal(a.toUpperCase())).status).toBe(409)
  expect((await claim(b)).status).toBe(200)
  await declare({ third: { generation: 1 } })
  expect((await refusal(a)).status).toBe(403)
  expect((await claim(c)).status).toBe(200)
  const records = (await (await deploy('GET', '/hosts')).json()).hosts
  expect(records.second.macs).toEqual([b])
  expect(records.third.macs).toEqual([c])
})

test('a generation interrupted before registration cannot switch to another disk', async () => {
  await claim()
  await declare({ 'enroll-test': { generation: 2 } })
  expect(await (await ready()).text()).toBe('reinstall')
  await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), store => store.kv.delete('code'))
  const grant = await (await authorize(new TOTP({ secret: seed }).generate())).json()
  expect(grant.retry_disk).toBe('a'.repeat(64))
  expect((await answer(a, grant.token, {}, null)).status).toBe(422)
  expect((await answer(a, grant.token, {}, 'b'.repeat(64))).status).toBe(409)
  expect((await answer(a, grant.token)).status).toBe(200)
})

test('only an authorized reinstall of the same machine gets the previous OS partition', async () => {
  const nonce = nonceOf(await (await claim()).text())
  const os_partition = '7a54ec8d-076e-434e-902e-f87e37c60a90'
  const register = id => call('POST', '/enroll/keys', nonce, { host_keys: 'original', os_partition: id })
  expect((await register('/dev/sda')).status).toBe(422)
  expect((await register(os_partition)).status).toBe(200)
  expect((await register('00000000-0000-0000-0000-000000000001')).status).toBe(409)
  await deploy('POST', '/import', await (await deploy('GET', '/export')).json())
  await deploy('POST', '/open')
  await declare({ 'enroll-test': { generation: 2 } })
  expect(await (await ready()).text()).toBe('reinstall')
  const preview = async mac => {
    await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), store => store.kv.delete('code'))
    return (await authorize(new TOTP({ secret: seed }).generate(), mac)).json()
  }
  expect((await preview(a)).os_partition).toBe(os_partition)
  await declare({ 'enroll-test': { generation: 2, replace_generation: 1 } })
  expect((await preview(b)).os_partition).toBeNull()
})

test('a generation bump reinstalls only the bound machine and retires its old credential', async () => {
  const oldNonce = nonceOf(await (await claim()).text())
  await keys(oldNonce)
  await declare({ 'enroll-test': { generation: 2 } })
  expect((await refusal(b)).status).toBe(403)
  expect((await claim()).status).toBe(200)
  expect((await refusal()).status).toBe(409)
  expect((await keys(oldNonce)).status).toBe(401)
  expect((await call('GET', `/first-boot/${oldNonce}`)).status).toBe(404)
})

test('a replacement retires old NICs and credentials across ledger recovery', async () => {
  const oldNonce = nonceOf(await (await claim(a)).text())
  const replacement = { 'enroll-test': { generation: 2, replace_generation: 1 } }
  await declare({ ...replacement, second: { generation: 1 } })
  expect((await refusal(b)).status).toBe(409)
  await declare(replacement)
  expect((await refusal(a)).status).toBe(403)
  expect((await claim(b)).status).toBe(200)
  expect((await refusal(c)).status).toBe(403)
  expect((await keys(oldNonce)).status).toBe(401)
  await deploy('POST', '/import', await (await deploy('GET', '/export')).json())
  await deploy('POST', '/open')
  await declare({ ...replacement, second: { generation: 1 } })
  expect((await refusal(a)).status).toBe(403)
  expect((await refusal(b)).status).toBe(409)
  expect((await claim(c)).status).toBe(200)
  await declare({ 'enroll-test': { generation: 3, replace_generation: 1 } })
  expect((await refusal(b)).status).toBe(403)
  await declare({ 'enroll-test': { generation: 3 } })
  const mixed = await refusal(b, a)
  expect(mixed.status).toBe(403)
  expect(await mixed.text()).toBe('retired network card')
  expect((await claim(b)).status).toBe(200)
})

// tests/live/replacement.sh expects these exact answers from the real Worker.
test('the console refusals at each step of a replacement match the live trial', async () => {
  const refused = async () => {
    const reply = await ready()
    return [reply.status, await reply.text()]
  }
  await claim(a)
  const ledger = await (await deploy('GET', '/export')).json()
  await deploy('POST', '/import', {})
  await deploy('POST', '/import', ledger)
  await deploy('POST', '/open')
  expect(await refused()).toEqual([409, 'generation used'])
  await declare({ 'enroll-test': { generation: 2, replace_generation: 1 } })
  expect(await refused()).toEqual([409, 'no eligible install'])
  expect((await claim(b)).status).toBe(200)
  expect(await refused()).toEqual([409, 'no eligible install'])
})

test('a replacement requires the recorded generation and exactly one increment', async () => {
  await declare({ 'enroll-test': { generation: 2, replace_generation: 1 } })
  expect((await refusal(a)).status).toBe(403)
  await declare(hosts)
  await claim(a)
  for (const replace_generation of [1, 2]) {
    await declare({ 'enroll-test': { generation: 3, replace_generation } })
    expect((await refusal(b)).status).toBe(403)
    expect((await refusal(a)).status).toBe(403)
  }
})

test('zero or several pending names cannot authorize an installation', async () => {
  await declare({})
  expect((await refusal()).status).toBe(403)
  await declare({ ...hosts, second: { generation: 1 } })
  expect((await refusal()).status).toBe(409)
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual({})
})

test('duplicate firmware identifiers stay distinct; conflicting NIC bindings are refused', async () => {
  const dmi = { system: { serial: 'To Be Filled By O.E.M.', uuid: '00000000-0000-0000-0000-000000000000' } }
  expect((await claim(a, dmi)).status).toBe(200)
  await declare({ ...hosts, second: { generation: 1 } })
  expect((await claim(b, dmi)).status).toBe(200)
  expect((await refusal(a, b)).status).toBe(409)
})

test('a host whose callback was lost can still enroll, retries reuse its key, and impostors are refused', async () => {
  const nonce = nonceOf(await (await claim()).text())
  expect(await (await call('GET', `/first-boot/${nonce}`)).text()).toContain(nonce)
  const replies = await Promise.all([keys(nonce), keys(nonce)])
  const [key, repeated] = await Promise.all(replies.map(reply => reply.text()))
  expect(repeated).toBe(key)
  expect(key).toMatch(/^tskey-test-/)
  expect(await (await keys(nonce)).text()).toBe(key)
  expect((await keys(nonce, 'ssh-ed25519 AAAAOTHER impostor\n')).status).toBe(409)
  expect((await keys('guessed-nonce')).status).toBe(401)
  const result = await (await deploy('GET', '/hosts')).json()
  expect(result.hosts['enroll-test']).toMatchObject({ name: 'enroll-test', state: 'registered' })
  expect(JSON.stringify(result)).not.toContain(key)
})

test('an expired key is replaced once for the same registered host before joining', async () => {
  const nonce = nonceOf(await (await claim()).text())
  const original = await (await keys(nonce)).text()
  await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), store => {
    const id = 'host:enroll-test'
    store.kv.put(id, { ...store.kv.get(id), authkey_expires: new Date(0).toISOString() })
  })
  expect((await keys(nonce, 'another host')).status).toBe(409)
  const renewed = await (await keys(nonce)).text()
  expect(renewed).toMatch(/^tskey-test-/)
  expect(renewed).not.toBe(original)
  expect(await (await keys(nonce)).text()).toBe(renewed)
  expect((await call('POST', '/enroll/joined', nonce, { node_id: 'n1' })).status).toBe(200)
  expect((await keys(nonce)).status).toBe(409)
  const record = (await (await deploy('GET', '/export')).json())['host:enroll-test']
  expect(record).not.toHaveProperty('authkey')
  expect(record).not.toHaveProperty('authkey_expires')
  expect(await statusPage()).toContain('Tailscale device key expiry at enrollment: disabled')
})

test('interrupted installer requests leave the current generation available for retry', async () => {
  const nonce = nonceOf(await (await claim()).text())
  const before = await (await deploy('GET', '/hosts')).json()
  for (const path of ['/enroll/retry', '/enroll/keys', '/enroll/joined', '/ready', '/authorize', '/answer']) {
    for (const body of ['', '{"phase":', 'null', '[]']) {
      const reply = await exports.default.fetch(`http://enroll.test${path}`, {
        method: 'POST', headers: { Authorization: `Bearer ${nonce}` }, body,
      })
      expect(reply.status).toBe(400)
    }
  }
  for (const network_interfaces of [null, {}, [null]]) {
    expect((await call('POST', '/ready', '', { network_interfaces })).status).toBe(400)
  }
  expect(await (await deploy('GET', '/hosts')).json()).toEqual(before)
  expect((await keys(nonce)).status).toBe(200)
})

test('first boot reports the failed phase without advancing enrollment or storing arbitrary logs', async () => {
  const nonce = nonceOf(await (await claim()).text())
  const host = async () => (await (await deploy('GET', '/hosts')).json()).hosts['enroll-test']
  expect((await host()).last_seen).toBeTruthy()
  const retry = (token, phase) => call('POST', '/enroll/retry', token, { phase, code: 1, detail: 'secret' })
  expect((await retry('invalid', 'register')).status).toBe(401)
  expect((await retry(nonce, 'raw command output')).status).toBe(400)
  await retry(nonce, 'register')
  await call('POST', '/enroll/progress', nonce, { phase: 'register' })
  await retry(nonce, 'register')
  expect((await host()).retry).toEqual({ phase: 'register', code: 1, count: 2, at: expect.any(String) })
  await retry(nonce, 'install')
  expect((await host()).retry).toMatchObject({ phase: 'install', count: 1, detail: 'secret' })
  await keys(nonce)
  expect((await host()).retry).toBeUndefined()
})

// Join, then let the host repeat it as its service does. `replies` answers each dispatch.
const joining = (nonce, replies, listed, check) => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), async store => {
  const sent = []
  store.dispatchDeploy = async (reason, probe, failure) => {
    sent.push(reason)
    const reply = replies.shift()
    if (reply === 'lost') throw Error('response lost')
    if (reply === 'outage') failure.unknown = true
    return reply.run ? reply : { dispatch_failed: true }
  }
  store.findDeploy = async () => listed.run
  const join = () => store.enroll(new Request('https://test/enroll/joined', {
    method: 'POST', headers: { Authorization: `Bearer ${nonce}` }, body: '{"node_id":"n1"}',
  }), 'joined')
  const host = () => store.kv.get('host:enroll-test')
  const elapse = ms => {
    const { dispatch, ...rest } = host()
    store.kv.put('host:enroll-test', { ...rest, dispatch: { ...dispatch, next: dispatch.next - ms } })
  }
  try { await check({ join, host, elapse, sent }) }
  finally { delete store.dispatchDeploy; delete store.findDeploy }
})

test('an accepted deployment is requested once', async () => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  await joining(nonce, [{ run: 123 }], {}, async ({ join, host, sent }) => {
    expect((await join()).status).toBe(200)
    expect((await join()).status).toBe(200)
    expect(sent).toEqual(['enrolled enroll-test'])
    expect(host()).toMatchObject({ state: 'joined', node_id: 'n1', address: '100.64.0.1', run: 123 })
    expect(host().authkey).toBeUndefined()
  })
  expect((await statusPage('application/json')).hosts[0]).toMatchObject({ state: 'joined', run: 123, last_seen: expect.any(String) })
  expect(await statusPage()).not.toContain('Dispatch unconfirmed')
})

test('a refused deployment is retried with a growing delay and shown until it succeeds', async () => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  await joining(nonce, [{ dispatch_failed: true }, { dispatch_failed: true }], {}, async ({ join, host, elapse, sent }) => {
    expect((await join()).status).toBe(503)
    expect(host()).toMatchObject({ state: 'joined', dispatch_failed: true })
    expect((await join()).status).toBe(503)
    expect(sent).toHaveLength(1)
    elapse(30_000)
    expect((await join()).status).toBe(503)
    elapse(30_000)
    expect((await join()).status).toBe(503)
    expect(sent).toHaveLength(2)
  })
  expect((await statusPage('application/json')).hosts[0]).toMatchObject({ dispatch: 'refused' })
  expect(await statusPage()).toContain('GitHub refused the deployment')
  await joining(nonce, [{ run: 9 }], {}, async ({ join, host, elapse }) => {
    elapse(60_000)
    expect((await join()).status).toBe(200)
    expect(host()).not.toHaveProperty('dispatch')
    expect(host()).not.toHaveProperty('dispatch_failed')
  })
})

test.each(['lost', 'outage'])('after a %s reply the Worker adopts the run it finds and otherwise waits before asking again', async reply => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  const listed = {}
  await joining(nonce, [reply, reply], listed, async ({ join, host, elapse, sent }) => {
    expect((await join()).status).toBe(503)
    expect(host().dispatch_failed).toBeUndefined()
    expect((await join()).status).toBe(503)
    expect(sent).toHaveLength(1)
    elapse(120_000)
    expect((await join()).status).toBe(503)
    expect(sent).toHaveLength(2)
    listed.run = 456
    expect((await join()).status).toBe(200)
    expect(sent).toHaveLength(2)
    expect(host().run).toBe(456)
  })
})

test('the run lookup accepts only a deployment requested for the same host', async () => {
  const urls = []
  vi.stubGlobal('fetch', async url => {
    urls.push(new URL(url))
    return Response.json({ workflow_runs: [{ id: 5, display_title: 'Enrollment dispatch check' }, { id: 6, display_title: 'Live trial abc' },
      { id: 7, display_title: 'Deploy' }, { id: 9, display_title: 'Enrollment deployment enrolled node1' },
      { id: 8, display_title: 'Enrollment deployment enrolled node1' }, { id: 4, display_title: 'Enrollment deployment enrolled node10' }] })
  })
  try {
    expect(await runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')),
      store => store.findDeploy('node1', Date.UTC(2026, 11, 30, 12)))).toBe(8)
    expect(urls[0].pathname).toBe('/repos/example/homelab/actions/workflows/deploy.yml/runs')
    expect(urls[0].searchParams.get('created')).toBe('>=2026-12-30T11:59:58Z')
  } finally { vi.unstubAllGlobals() }
})

test('a host that missed the reply to its join stops retrying after verification, and nobody else can', async () => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  const join = (token, node_id = 'n1') => call('POST', '/enroll/joined', token, { node_id })
  expect((await join(nonce)).status).toBe(200)
  await deploy('POST', '/verified/enroll-test', { commit: 'manual' })
  const before = (await (await deploy('GET', '/hosts')).json()).hosts
  expect(before['enroll-test']).not.toHaveProperty('retired_nonce')
  expect((await join(nonce)).status).toBe(200)
  expect((await join(nonce, 'n2')).status).toBe(401)
  expect((await join('0'.repeat(64))).status).toBe(401)
  expect((await keys(nonce)).status).toBe(401)
  expect((await call('POST', '/enroll/retry', nonce, { phase: 'confirm', code: 1 })).status).toBe(401)
  expect((await (await deploy('GET', '/hosts')).json()).hosts).toEqual(before)
  await declare({ 'enroll-test': { generation: 2 } })
  await claim()
  expect((await join(nonce)).status).toBe(401)
})

const diagnosed = async action => (await (await deploy('GET', '/diagnostics')).json()).events.filter(e => e.action === action)
const forget = () => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), store => {
  store.memory.faults.clear()
  for (const [key] of store.kv.list({ prefix: 'diag:' })) store.kv.delete(key)
})

test('a used generation and a changed approval are explained on the console and in the lab history', async () => {
  await forget()
  await claim()
  for (let i = 0; i < 3; i++) {
    const reply = await ready()
    expect([reply.status, await reply.text()]).toEqual([409, 'generation used'])
  }
  const used = await diagnosed('Start another install')
  expect(used).toHaveLength(1)
  expect(used[0]).toMatchObject({ host: 'enroll-test', generation: 1, message: expect.stringContaining('already used') })
  // Another machine learns nothing about the bound one.
  expect(await (await call('POST', '/ready', '', { network_interfaces: [{ mac: b }] })).text()).toBe('no eligible install')
})

test('only a live install grant can add an installer console failure', async () => {
  await forget()
  const send = (token, detail = 'Disk changed') => call('POST', '/installer', token, { detail })
  expect((await send('')).status).toBe(401)
  const { token } = await (await authorize(new TOTP({ secret: seed }).generate())).json()
  expect((await send('wrong')).status).toBe(401)
  expect((await send(token, 5)).status).toBe(400)
  expect((await send(token, 'Disk changed ' + token + 'x'.repeat(9000))).status).toBe(200)
  const [entry] = await diagnosed('Installer console')
  expect(entry).toMatchObject({ host: 'enroll-test', generation: 1 })
  expect(entry.message).not.toContain(token)
  expect(entry.message.length).toBeLessThan(4100)
  await deploy('POST', '/close')
  expect((await send(token)).status).toBe(401)
})

test('a stalled or failed Proxmox install is visible before first boot', async () => {
  await forget()
  const nonce = nonceOf(await (await claim()).text())
  await call('POST', '/enroll/progress', nonce, { phase: 'installer' })
  const view = async () => (await statusPage('application/json')).hosts[0]
  expect(await view()).toMatchObject({ state: 'answered', phase: 'installer', last_seen: expect.any(String) })
  await call('POST', '/enroll/retry', nonce, { phase: 'installer', code: 1, detail: 'no space on /dev/sda' })
  expect(await view()).toMatchObject({ retry: { phase: 'installer', code: 1, count: 1 } })
  expect(JSON.stringify(await view())).not.toContain('no space')
  expect(await diagnosed('Proxmox installer')).toHaveLength(1)
})

test('deployment progress keeps an optional run attempt', async () => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  const send = fields => deploy('POST', '/progress', { hosts: ['enroll-test'], commit: 'c1', run: '5', stage: 'Apply', ...fields })
  await send({})
  expect((await (await deploy('GET', '/hosts')).json()).hosts['enroll-test'].deployment).not.toHaveProperty('attempt')
  await send({ attempt: 2 })
  expect((await statusPage('application/json')).hosts[0]).toMatchObject({ run: '5', attempt: '2', stage: 'Apply' })
  expect((await send({ attempt: 'many' })).status).toBe(400)
})

async function statusPage(accept = 'text/html') {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.DEPLOY_TOKEN + ':status'))
  const auth = 'Basic ' + btoa('lab:' + new Uint8Array(digest).toHex())
  const page = await exports.default.fetch('https://enroll.test/status', { headers: { Authorization: auth, Accept: accept } })
  expect(page.status).toBe(200)
  expect(page.headers.get('Cache-Control')).toBe('no-store')
  return accept === 'application/json' ? page.json() : page.text()
}

test('owner enrollment checks disclose generations and lockout without machine credentials', async () => {
  const read = () => statusPage('application/json')
  const pending = { name: 'enroll-test', generation: 1, recorded: null, state: 'pending' }
  expect(await read()).toEqual({ domain: 'lab.test', open: true, locked: false, hosts: [pending] })
  for (let i = 0; i < 5; ++i) await authorize('bad')
  expect((await read()).locked).toBe(true)
  await deploy('POST', '/import', {})
  expect((await read()).open).toBe(false)
  const open = await exports.default.fetch('https://enroll.test/open', { method: 'POST',
    headers: { Authorization: 'Bearer deploy-test-token', Accept: 'application/json' } })
  expect(await open.json()).toEqual({ open: true })
  expect((await read()).locked).toBe(false)
  const nonce = nonceOf(await (await claim()).text())
  expect((await keys(nonce)).status).toBe(200)
  await declare({ 'enroll-test': { generation: 2 } })
  expect((await read()).hosts).toEqual([{ ...pending, generation: 2, recorded: 1 }])
  expect(await statusPage()).toContain('Waiting for USB, generation 2')
})

test('opening enrollment is bound to the hosts the owner reviewed', async () => {
  const pending = { name: 'enroll-test', generation: 1, recorded: null, state: 'pending' }
  const read = () => statusPage('application/json')
  const open = approved => exports.default.fetch('https://enroll.test/open', { method: 'POST', body: JSON.stringify({ approved }),
    headers: { Authorization: 'Bearer deploy-test-token', Accept: 'application/json' } })
  await deploy('POST', '/close')
  await declare({ second: { generation: 1 } })
  expect((await open([pending])).status).toBe(409)
  expect((await read()).open).toBe(false)
  for (const invalid of [null, 'enroll-test', [null], []]) expect((await open(invalid)).status).toBe(409)

  // A valid approval stops applying when a later deployment changes the target.
  await declare(hosts)
  expect((await open([pending])).status).toBe(200)
  expect((await ready()).status).toBe(200)
  const code = new TOTP({ secret: seed }).generate()
  const { token } = await (await authorize(code)).json()
  await declare({ second: { generation: 1 } })
  expect(await (await ready()).text()).toBe('approval changed')
  expect((await answer(a, token)).status).toBe(409)
  expect(await read()).toMatchObject({ open: true, stale: true })
  expect((await open([{ ...pending, name: 'second' }])).status).toBe(200)
  expect(await read()).not.toHaveProperty('stale')
  expect((await ready()).status).toBe(200)
  expect(await (await deploy('GET', '/export')).json()).not.toHaveProperty('approval')
})

test('only a whole-VM report can satisfy the VM deadline and redeploy preserves its evidence', async () => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  await call('POST', '/enroll/joined', nonce, { node_id: 'n1' })
  const verify = backups => deploy('POST', '/verified/enroll-test', { commit: 'c1', backups })
  const report = async (scope, result) => {
    const material = new TextEncoder().encode(`${env.DEPLOY_TOKEN}:${scope}:enroll-test:1`)
    const token = new Uint8Array(await crypto.subtle.digest('SHA-256', material)).toHex()
    return exports.default.fetch('https://enroll.test/backup/enroll-test', {
      method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: result,
    })
  }
  expect((await verify(true)).status).toBe(400)
  expect((await report('backup', 'success')).status).toBe(401)
  await verify('vm')
  expect(await statusPage()).toContain('Backup Pending')
  expect((await report('backup', 'success')).status).toBe(401)
  expect((await report('vm-backup', 'success')).status).toBe(200)
  await verify('vm')
  expect(await statusPage()).toContain('Backup Succeeded')
  expect((await report('vm-backup', 'failed')).status).toBe(200)
  expect(await statusPage()).toContain('Backup Failed')
  await verify(false)
  expect((await report('vm-backup', 'success')).status).toBe(401)
})

test('daily backup reports are scoped to one installation and preserve the last success', async () => {
  const nonce = nonceOf(await (await claim()).text())
  await keys(nonce)
  await call('POST', '/enroll/joined', nonce, { node_id: 'n1' })
  await deploy('POST', '/verified/enroll-test', { commit: 'c1', backups: 'vm' })
  expect(await statusPage()).toContain('Backup Pending')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(env.DEPLOY_TOKEN + ':vm-backup:enroll-test:1'))
  const token = new Uint8Array(digest).toHex()
  const report = result => exports.default.fetch('https://enroll.test/backup/enroll-test', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: result,
  })
  expect((await call('GET', '/hosts', token)).status).toBe(401)
  expect((await report('success')).status).toBe(200)
  expect(await statusPage()).toContain('Backup Succeeded')
  const last = (await (await deploy('GET', '/hosts')).json()).hosts['enroll-test'].backup.lastSuccess
  const stopReporting = () => runInDurableObject(env.STORE.get(env.STORE.idFromName('enrollment')), store => {
    const h = store.kv.get('host:enroll-test')
    h.backup.at = '2000-01-01T00:00:00Z'
    store.kv.put('host:enroll-test', h)
  })
  await stopReporting()
  expect(await statusPage()).toContain('Backup Overdue')
  await report('exit-code')
  expect(await statusPage()).toContain('Backup Failed · Last success ' + last)
  await stopReporting()
  expect(await statusPage()).toContain('Backup Overdue (last attempt failed)')
  await declare({ 'enroll-test': { generation: 2 } })
  await claim()
  expect((await report('success')).status).toBe(401)
  expect(await statusPage()).not.toContain('Last success')
})

test('a power request is consumed once and importing enrollment cannot rewind it', async () => {
  const nonce = nonceOf(await (await claim()).text())
  const issued = Math.floor(Date.now() / 1000) - 5
  const path = '/power/enroll-test'
  const reserve = (stamp = issued, generation = 1) => deploy('POST', path, { generation, issued: stamp })
  await keys(nonce)
  await call('POST', '/enroll/joined', nonce, { node_id: 'n1' })
  expect((await reserve()).status).toBe(409)
  await deploy('POST', '/verified/enroll-test', { commit: 'c1' })
  const records = await (await deploy('GET', '/export')).json()
  expect((await call('POST', path, 'not-deploy', { generation: 1, issued })).status).toBe(401)
  expect((await reserve(issued, 2)).status).toBe(409)
  for (const invalid of [issued - 900, issued + 100, String(issued), null])
    expect((await reserve(invalid)).status).toBe(409)
  const attempts = await Promise.all([reserve(), reserve()])
  expect(attempts.map(r => r.status).sort()).toEqual([200, 409])
  expect(await (await deploy('GET', '/export')).json()).not.toHaveProperty('power:enroll-test')
  await deploy('POST', '/import', { ...records, 'power:enroll-test': 0 })
  expect((await reserve()).status).toBe(409)
  expect((await reserve(issued - 1)).status).toBe(409)
  expect((await reserve(issued + 1)).status).toBe(200)
  await declare({ 'enroll-test': { generation: 2 } })
  expect((await reserve(issued + 2)).status).toBe(409)
})

test('a verified deployment records its commit and retires the generation credential', async () => {
  const nonce = nonceOf(await (await claim()).text())
  expect((await deploy('POST', '/verified/enroll-test', { commit: 'c1' })).status).toBe(409)
  await keys(nonce)
  const joins = await Promise.all(['n1', 'n2'].map(node_id => call('POST', '/enroll/joined', nonce, { node_id })))
  expect(joins.map(reply => reply.status).sort()).toEqual([200, 409])
  expect((await deploy('POST', '/verified/enroll-test', { commit: 'c1' })).status).toBe(200)
  expect((await keys(nonce)).status).toBe(401)
  expect((await call('GET', `/first-boot/${nonce}`)).status).toBe(404)
  const result = await (await deploy('GET', '/hosts')).json()
  expect(result.hosts['enroll-test']).toMatchObject({ state: 'verified', verified_commit: 'c1', address: '100.64.0.1' })
  await declare({ 'enroll-test': { generation: 1, alias: 'delphi' } })
  expect((await refusal()).status).toBe(409)
  expect(await statusPage()).toContain('delphi (enroll-test)')
  const failed = { hosts: ['enroll-test'], commit: 'c2', run: '123', stage: 'Failed at <apply>' }
  expect((await call('POST', '/progress', 'invalid', failed)).status).toBe(401)
  await deploy('POST', '/progress', failed)
  expect((await deploy('GET', '/status')).status).toBe(401)
  const html = await statusPage()
  expect(html).toContain('Requested c2 · Last verified c1')
  expect(html).toContain('Failed at &lt;apply>')
  expect(html).toContain('/actions/runs/123')
  expect(html).not.toContain('AAAAHOST')
})
