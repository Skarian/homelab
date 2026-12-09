import { exports } from 'cloudflare:workers'
import { beforeEach, expect, test } from 'vitest'

const call = (method, path, token, body) => exports.default.fetch(`http://enroll.test${path}`, {
  method, headers: { Authorization: `Bearer ${token}` }, body: body && JSON.stringify(body),
})
const deploy = (method, path, body) => call(method, path, 'deploy-test-token', body)
const answer = (serial, token = 'usb-test-token') => call('POST', '/answer', token, { $schema: { version: '1.0' }, dmi: { system: { serial } }, network_interfaces: [] })
const nonceOf = answerText => answerText.match(/first-boot\/([0-9a-f]+)"/)[1]
const keys = (nonce, host_keys = 'ssh-ed25519 AAAAHOST root@alpha\n') =>
  call('POST', '/enroll/keys', nonce, { host_keys, ca: 'CA', disks: [] })

beforeEach(async () => {
  await deploy('POST', '/import', {})
  await deploy('POST', '/open')
})

test('missing or restored records keep installs closed until a person opens enrollment', async () => {
  await deploy('POST', '/import', {})
  expect((await answer('HOMELAB-TEST-A')).status).toBe(503)
  await deploy('POST', '/open')
  expect((await answer('HOMELAB-TEST-A')).status).toBe(200)
  const backup = await (await deploy('GET', '/export')).json()
  await deploy('POST', '/import', backup)
  expect((await answer('HOMELAB-TEST-A')).status).toBe(503)
  await deploy('POST', '/open')
  expect((await answer('HOMELAB-TEST-A')).status).toBe(409) // the restored claim still counts
})

test('installer credential and identity are required before any destructive answer', async () => {
  expect((await answer('HOMELAB-TEST-A', 'wrong')).status).toBe(401)
  expect((await answer('HOMELAB-TEST-X')).status).toBe(403)
  expect((await answer('HOMELAB-TEST-G')).status).toBe(422) // a glob could match a data disk
  expect((await answer('HOMELAB-TEST-N')).status).toBe(422) // missing generation would bypass the once-only claim
  expect((await call('GET', '/hosts', 'usb-test-token')).status).toBe(401)
})

test('an answer selects only the declared disk and carries no installer credential', async () => {
  const alpha = await (await answer('HOMELAB-TEST-A')).text()
  expect(alpha).toContain('filter.DEVNAME = "/dev/nvme0n1"')
  expect(alpha).toContain('fqdn = "alpha.skaria.cloud"')
  expect(alpha).not.toContain('usb-test-token')
  const beta = await (await answer('HOMELAB-TEST-B')).text()
  expect(beta).toContain('filter.ID_SERIAL_SHORT = "BETA-OS"')
  expect(beta).not.toContain('DEVNAME')
})

test('a generation is served once, even to concurrent or retried requests', async () => {
  const statuses = (await Promise.all([answer('HOMELAB-TEST-A'), answer('HOMELAB-TEST-A')])).map(r => r.status)
  expect(statuses.sort()).toEqual([200, 409])
  // A lost response or missing callback does not authorize another wipe.
  expect((await answer('HOMELAB-TEST-A')).status).toBe(409)
})

test('a host whose callback was lost can still enroll, retries reuse its key, and impostors are refused', async () => {
  const nonce = nonceOf(await (await answer('HOMELAB-TEST-A')).text())
  expect(await (await call('GET', `/first-boot/${nonce}`)).text()).toContain(nonce)
  const replies = await Promise.all([keys(nonce), keys(nonce)])
  const [key, repeated] = await Promise.all(replies.map(reply => reply.text()))
  expect(repeated).toBe(key)
  expect(key).toMatch(/^tskey-test-/)
  expect(await (await keys(nonce)).text()).toBe(key)
  expect((await keys(nonce, 'ssh-ed25519 AAAAOTHER impostor\n')).status).toBe(409)
  expect((await keys('guessed-nonce')).status).toBe(401)
  const hosts = await (await deploy('GET', '/hosts')).json()
  expect(hosts.hosts['HOMELAB-TEST-A']).toMatchObject({ name: 'alpha', state: 'registered' })
  expect(JSON.stringify(hosts)).not.toContain(key)
})

test('a verified deployment records its commit and retires the generation credential', async () => {
  const nonce = nonceOf(await (await answer('HOMELAB-TEST-A')).text())
  expect((await deploy('POST', '/verified/HOMELAB-TEST-A', { commit: 'c1' })).status).toBe(409)
  await keys(nonce)
  const joins = await Promise.all(['n1', 'n2'].map(node_id => call('POST', '/enroll/joined', nonce, { node_id })))
  expect(joins.map(reply => reply.status).sort()).toEqual([200, 409])
  expect((await deploy('POST', '/verified/HOMELAB-TEST-A', { commit: 'c1' })).status).toBe(200)
  expect((await keys(nonce)).status).toBe(401)
  expect((await call('GET', `/first-boot/${nonce}`)).status).toBe(404)
  const hosts = await (await deploy('GET', '/hosts')).json()
  expect(hosts.hosts['HOMELAB-TEST-A']).toMatchObject({ state: 'verified', verified_commit: 'c1', address: '100.64.0.1' })
})
