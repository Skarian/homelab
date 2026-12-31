import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IO, Stop } from '../dist/io.mjs'
import { Lab, inTailnet } from '../dist/lab.mjs'
import { alerts, health } from '../dist/health.mjs'
import { capacity, devices, hosts, inspectHost, inspectVm, vms } from '../dist/inventory.mjs'
import { approve, backups, confirmation, power, restore, staging } from '../dist/actions.mjs'

const domain = 'example.test', repo = 'owner/lab'
const GiB = 1024 ** 3, ca = '-----BEGIN CERTIFICATE-----\nfixture'
const secret = 'hidden'.repeat(6), ticket = 'f'.repeat(32)
const snapshot = 'vm/202/2026-12-15T12:30:10Z'
const restoreArgs = { source: 'first', snapshot, to: 'second', storage: 'local-lvm', id: '402' }
const node = { name: 'first', state: 'verified', generation: 2, address: '100.64.0.2', ca }

class Fixture extends IO {
  pollDelay = 0
  rows = [{ ...node }]
  calls = []
  dispatches = []
  active = []
  settings = { LAB_DOMAIN: domain, LAB_ENABLED: 'true', LAB_PLATFORM: 'true', LAB_MONITORING: 'true',
    LAB_VM_BACKUP: 'true', LAB_STAGING: 'true', LAB_POWER: 'true' }
  login = 'owner'
  state = { enabled: true, active: [], history: [], jobs: { deployment: { at: Date.now(), ok: true } }, backups: {},
    reports: { first: { at: Date.now(), generation: 2, storage: 23.5, security: 0 } } }
  resources = [{ remote: 'first', resources: [{ type: 'node' }] }]
  nodes = [{ node: 'first', status: 'online' }]
  events = [{ kind: 'backup', at: Date.now(), source: 'first', generation: 2, result: 'success', snapshot }]
  pve = {
    status: { cpuinfo: { cpus: 8, model: 'model' }, memory: { total: 16 * GiB }, kversion: '6.8' },
    storage: [{ storage: 'local-lvm', type: 'lvmthin', active: 1, avail: 10 * GiB, total: 60 * GiB }],
    qemu: [{ vmid: 202, name: 'delphi', status: 'running', cpus: 2, maxmem: GiB, uptime: 42 },
      { vmid: 9003, template: 1, name: 'template' }],
    lxc: [{ vmid: 310, name: 'other', status: 'stopped', cpus: 1, maxmem: GiB }],
    'qemu/202/config': { onboot: 1, cores: 2, sockets: 2, memory: 2048, virtio0: 'local-lvm:disk,size=10G',
      sshkeys: secret, args: secret, description: secret, cipassword: secret },
    'lxc/310/config': { memory: 512, cores: 1 },
    'qemu/202/pending': [], 'lxc/310/pending': [], 'tasks?source=active': [],
    'disks/list': [{ devpath: '/dev/sda', size: GiB, notes: secret }], network: [],
    'hardware/pci?pci-class-blacklist=': [{ id: '0000:01:00.0', iommugroup: 5 }],
  }
  constructor() {
    super()
    this.json = this.nonInteractive = true
    Object.assign(process.env, { HOMELAB_DOMAIN: domain, HOMELAB_REPO: repo, HOMELAB_OPERATIONS_TOKEN: secret,
      HOMELAB_PDM_READER: secret, HOMELAB_PVE_READERS: JSON.stringify({ 'first:g2': secret, 'second:g5': secret }) })
    delete process.env.OPERATIONS_TOKEN
    this.lab = new Lab(this, domain, repo, true, secret)
  }

  run(tool, args, opts = {}) {
    assert.equal(tool, 'gh')
    assert.deepEqual(args.slice(0, 3), ['api', '--hostname', 'github.com'])
    const route = args[7].replace(/^repos\/owner\/lab\/?/, '')
    const path = route.split('?')[0]
    this.calls.push([path, args[6], opts.data])
    if (path === '/user') return JSON.stringify({ login: this.login })
    if (!path) return JSON.stringify({ permissions: { admin: true }, owner: { login: 'owner' }, full_name: repo, default_branch: 'main' })
    if (path === 'actions/variables') return JSON.stringify({ total_count: Object.keys(this.settings).length,
      variables: Object.entries(this.settings).map(([name, value]) => ({ name, value })) })
    if (/^actions\/workflows\/\w+\.yml$/.test(path))
      return JSON.stringify({ path: '.github/workflows/' + path.split('/').pop(), state: 'active' })
    if (path.endsWith('/dispatches')) {
      this.dispatches.push([path, opts.data])
      return JSON.stringify({ workflow_run_id: 123 })
    }
    if (path.endsWith('/runs')) return JSON.stringify({ workflow_runs: this.active })
    if (path === 'actions/runs/42/cancel') return ''
    assert.fail('unexpected GitHub call ' + route)
  }

  async request(host, path, opts) {
    this.calls.push([host, path, opts])
    if (host === 'enroll.' + domain) {
      assert.equal(opts.bearer, secret)
      if (path === '/inventory') return structuredClone({ domain, hosts: this.rows })
      if (path === '/history') return structuredClone(this.events)
      if (path === '/alerts') {
        if (opts.method === 'PUT' && !this.ignore) this.state.enabled = opts.data.enabled
        return structuredClone(this.state)
      }
      if (path === '/request-restore') return { id: ticket }
      assert.fail(path)
    }
    if (host === 'home.' + domain) {
      assert.equal(opts.headers.Authorization, 'PDMAPIToken operations@pdm!agent:' + secret)
      if (path === '/api2/json/resources/list?max-age=0') return { data: this.resources }
      assert.equal(path, '/api2/json/pve/remotes/first/nodes')
      return { data: this.nodes }
    }
    const row = this.rows.find(r => host === r.name + '.' + this.lab.domain)
    assert.equal(opts.address, row.address)
    assert.equal(opts.ca, ca)
    assert.equal(opts.port, 8006)
    assert.equal(opts.headers.Authorization, 'PVEAPIToken=homelab-agent@pve!g' + row.generation + '=' + secret)
    const key = path.slice(('/api2/json/nodes/' + row.name + '/').length)
    assert.ok(Object.hasOwn(this.pve, key), key)
    return { data: structuredClone(this.pve[key]) }
  }

  destination() {
    this.rows.push({ ...node, name: 'second', generation: 5, address: '100.70.0.3' })
  }
}

test('health uses the current generation and the Worker 15-minute deadline even when email is muted', async () => {
  const f = new Fixture()
  f.state.enabled = false
  const sample = f.state.reports.first
  assert.equal((await health(f.lab, 'health', false)).exit, 0)
  f.state.reports.first.appliances = { management: { ready: true }, backup: null }
  const starting = await health(f.lab, 'health', false)
  assert.equal(starting.exit, 4)
  assert.match(starting.text, /first backup VM is not ready\. It may still be starting/)
  assert.doesNotMatch(starting.text, /management VM is not ready/)
  delete f.state.reports.first.appliances
  sample.at = Date.now() - 900_000
  const stale = await health(f.lab, 'health', false)
  assert.equal(stale.exit, 4)
  assert.equal(stale.data.hosts[0].status, 'stale')
  sample.generation = 1
  const waiting = await health(f.lab, 'health', false)
  assert.equal(waiting.data.hosts[0].report, null)
  assert.equal(waiting.data.healthy, false)
  delete f.state.reports.first
  assert.equal((await health(f.lab, 'health', false)).exit, 4)
  const other = new Fixture()
  other.rows = []
  assert.equal((await health(other.lab, 'health', false)).exit, 4)
  await assert.rejects(health(other.lab, 'health', false, 'absent'), /Unknown host/)
})

test('status summarizes jobs and URLs while health fails on global incidents or incomplete enrollment', async () => {
  const f = new Fixture()
  f.rows.push({ name: 'pending', generation: 3, state: 'pending' })
  assert.equal((await health(f.lab, 'health', false)).exit, 4)
  f.state.active = ['deployment/failed']
  const status = await health(f.lab, 'status', false)
  assert.equal(status.exit, 0)
  assert.equal(status.data.healthy, false)
  assert.match(status.text, /Deployment failed/)
  assert.deepEqual(status.data.active, ['deployment/failed'])
  assert.equal(status.data.urls.backup, 'https://backup.example.test')
  assert.equal((await health(f.lab, 'health', false, 'first')).exit, 0)
  f.state.active.push('first/backup/verify')
  const scoped = await health(f.lab, 'health', false, 'first')
  assert.equal(scoped.exit, 4)
  assert.equal(scoped.data.hosts[0].status, 'degraded')
  assert.deepEqual(scoped.data.active, ['first/backup/verify'])
  assert.equal(f.calls.every(([host]) => host === 'enroll.' + domain), true)
})

test('live health checks both the PDM aggregate and the actual remote', async () => {
  const f = new Fixture()
  assert.equal((await health(f.lab, 'health', true)).exit, 0)
  f.nodes[0].status = 'offline'
  const down = await health(f.lab, 'health', true)
  assert.equal(down.exit, 4)
  assert.equal(down.data.hosts[0].status, 'unreachable')
  f.nodes[0].status = 'online'
  f.resources[0].error = 'down'
  assert.equal((await health(f.lab, 'health', true)).exit, 4)
  f.resources = []
  assert.equal((await health(f.lab, 'health', true)).exit, 4)
})

test('alert changes need consent, are idempotent and are checked after the write', async () => {
  const f = new Fixture()
  await assert.rejects(alerts(f.lab, 'mute'), { exit: 3 })
  f.yes = true
  await alerts(f.lab, 'mute')
  await alerts(f.lab, 'mute')
  assert.equal(f.calls.filter(c => c[2].method === 'PUT').length, 1)
  assert.equal((await alerts(f.lab, 'list')).data.enabled, false)
  f.ignore = true
  await assert.rejects(alerts(f.lab, 'resume'), /did not confirm/)
  f.ignore = false
  assert.equal((await alerts(f.lab, 'resume')).data.enabled, true)
})

test('scoped mode never guesses a destination or falls back to owner credentials', async () => {
  const f = new Fixture()
  delete process.env.HOMELAB_DOMAIN
  await assert.rejects(Lab.open(f), /explicitly/)
  process.env.HOMELAB_DOMAIN = domain
  delete process.env.HOMELAB_PVE_READERS
  await assert.rejects(f.lab.vms(), /disabled in scoped mode/)
  process.env.HOMELAB_PVE_READERS = JSON.stringify({ 'first:g1': secret })
  await assert.rejects(f.lab.vms(), /first:g2/)
  delete process.env.HOMELAB_OPERATIONS_TOKEN
  await assert.rejects((await Lab.open(f)).hosts(), /disabled in scoped mode/)
  assert.equal(f.calls.length, 1)
})

test('reject incomplete or untrusted inventory before sending a Proxmox password', async () => {
  for (const address of ['100.63.255.255', '100.128.0.0', '127.0.0.1', 'host.invalid']) assert.equal(inTailnet(address), false)
  for (const patch of [{ address: '192.168.0.1' }, { ca: undefined }, { state: 'joined' }]) {
    const f = new Fixture()
    Object.assign(f.rows[0], patch)
    await assert.rejects(inspectHost(f.lab, 'first'), /enrollment|verified/)
    assert.equal(f.calls.length, 1)
  }
  const f = new Fixture()
  f.rows.push(node)
  await assert.rejects(hosts(f.lab), /Invalid enrollment/)
})

test('host and VM output omit the CA and unselected config including pending secrets', async () => {
  const f = new Fixture()
  f.pve['qemu/202/pending'].push({ key: 'cipassword', pending: secret })
  const vm = await inspectVm(f.lab, 'delphi')
  assert.deepEqual(vm.data.pending, ['cipassword'])
  assert.deepEqual(Object.keys(vm.data.devices), ['virtio0'])
  assert.equal((await vms(f.lab)).data.vms.length, 1)
  assert.equal((await inspectHost(f.lab, 'first')).data.guests.length, 2)
  const hardware = await devices(f.lab, 'first')
  assert.deepEqual(hardware.data.unavailable, ['usb'])
  assert.match(hardware.text, /ssh root@first\.\S+ pvesh get \/nodes\/first\/hardware\/usb/)
  assert.doesNotMatch(hardware.text, /Unavailable/)
  assert.equal(hardware.data.pci[0].iommugroup, 5)
  const result = JSON.stringify([await hosts(f.lab), vm, hardware])
  assert.ok(!result.includes('CERTIFICATE') && !result.includes(secret))
})

test('capacity counts stopped guests and pending increases, without promising storage based on physical bytes', async () => {
  const f = new Fixture()
  f.rows.push({ name: 'next', state: 'pending', generation: 1 })
  const result = await capacity(f.lab, 'first')
  assert.deepEqual((await capacity(f.lab)).data, { hosts: [result.data], pending: ['next'] })
  assert.deepEqual(result.data.vcpus, { total: 8, committed: 5, remaining: 3 })
  assert.deepEqual(result.data.memoryBytes, { total: 16 * GiB, committed: 3 * GiB, reserve: 2 * GiB, remaining: 11 * GiB })
  assert.equal(result.data.storage[0].physicalFreeBytes, 10 * GiB)
  assert.equal(result.data.storage[0].allocatableBytes, null)
  delete f.pve.qemu[0].maxmem
  await assert.rejects(capacity(f.lab, 'first'), /Incomplete/)
})

test('identical names or IDs across standalone hosts require explicit selection', async () => {
  const f = new Fixture()
  f.destination()
  await assert.rejects(f.lab.vm('delphi'), /Ambiguous VM/)
  await assert.rejects(f.lab.vm('202'), /Ambiguous VM/)
  assert.equal((await f.lab.vm('202', 'second')).host, 'second')
})

test('power matches the trusted Python receipt format and never auto-confirms from --yes', async () => {
  assert.equal(confirmation(['first', '2', '202', 'shutdown'], ['202:delphi:running'], 1700000000),
    '1700000000-1252637b2da06575eede545c259eece2a162833cbe5be007f28a5963ccf2d590')
  const f = new Fixture()
  f.yes = true
  const request = args => power(f.lab, 'vm', 'stop', 'delphi', args)
  await assert.rejects(request({}), { exit: 3 })
  const { data: { confirm } } = await request({ 'dry-run': true })
  assert.deepEqual(f.dispatches, [])
  await assert.rejects(request({ confirm: '1700000000-wrong' }), /expired/)
  f.lab.repo = 'owner/second-lab'
  await assert.rejects(request({ confirm }), /selected lab changed/)
  f.lab.repo = repo
  f.lab.domain = 'second.test'
  await assert.rejects(request({ confirm }), /selected lab changed/)
  f.lab.domain = domain
  assert.deepEqual(f.dispatches, [])
  const result = await request({ confirm })
  assert.equal(result.data.run, 123)
  const receipt = confirmation(['first', '2', '202', 'shutdown'], ['202:delphi:running'], Number(confirm.split('-')[0]))
  assert.notEqual(receipt, confirm)
  assert.deepEqual(f.dispatches, [['actions/workflows/power.yml/dispatches', { ref: 'main',
    inputs: { node: 'first', target: '202', generation: '2', action: 'shutdown', confirm: receipt, command: f.diagnostics.id } }]])
})

test('host impact includes containers and onboot, and a stale, pending or busy request cannot dispatch', async () => {
  const f = new Fixture()
  const request = args => power(f.lab, 'host', 'reboot', 'first', args)
  const { data } = await request({ 'dry-run': true })
  assert.deepEqual(data.guests, ['202:delphi:running:onboot1', '310:other:stopped:onboot0'])
  const { confirm } = data
  f.pve['lxc/310/config'].onboot = 1
  await assert.rejects(request({ confirm }), /inventory changed/)
  f.pve['qemu/202/pending'].push({ key: 'memory', pending: 4096 })
  await assert.rejects(request({ confirm }), /pending/)
  f.pve['qemu/202/pending'] = []
  f.pve['tasks?source=active'].push({ type: 'vzdump' })
  await assert.rejects(request({ confirm }), /conflicting/)
  assert.deepEqual(f.dispatches, [])
})

test('backup list only offers successful backups and distinguishes a history entry from PBS availability', async () => {
  const f = new Fixture()
  f.events.push({ ...f.events[0], result: 'failed' }, { ...f.events[0], kind: 'restore', result: 'isolated' })
  const list = await backups(f.lab, 'list', { vm: 'delphi' })
  assert.equal(list.data.points.length, 1)
  assert.match(list.data.note, /Pruned/)
  assert.equal((await backups(f.lab, 'history', { source: 'first' })).data.events[0].result, 'isolated')
})

test('restore can recover from a retired host with only private metadata and an opaque Actions ticket', async () => {
  const f = new Fixture()
  f.destination()
  f.rows.shift()
  f.yes = true
  const job = { source: 'first', snapshot, destination: 'second', generation: 5, target: 402, storage: 'local-lvm' }
  assert.deepEqual((await restore(f.lab, '202', { ...restoreArgs, 'dry-run': true })).data, job)
  assert.equal(f.calls.length, 1)
  await restore(f.lab, '202', restoreArgs)
  const attempts = f.calls.filter(c => c[1] === '/request-restore')
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0][2].method, 'POST')
  assert.deepEqual(attempts[0][2].data, job)
  assert.deepEqual(f.dispatches, [['actions/workflows/restore.yml/dispatches', { ref: 'main', inputs: { request: ticket, command: f.diagnostics.id } }]])
})

test('unsafe targets, ambiguous namespaces and wrong repo or actor fail before a restore request', async () => {
  const f = new Fixture()
  f.destination()
  f.yes = true
  for (const change of [{ id: '202' }, { id: '9101' }, { storage: '/tmp' }, { snapshot: snapshot.replace('202/', '502/') }])
    await assert.rejects(restore(f.lab, '202', { ...restoreArgs, ...change }), { exit: 2 })
  f.events.push({ ...f.events[0], source: 'third' })
  await assert.rejects(restore(f.lab, '202', { ...restoreArgs, source: undefined }), /namespace/)
  f.login = 'other'
  await assert.rejects(restore(f.lab, '202', restoreArgs), /owner/)
  f.login = 'owner'
  f.settings.LAB_DOMAIN = 'different.test'
  await assert.rejects(restore(f.lab, '202', restoreArgs), /different lab/)
  assert.equal(f.calls.some(c => c[1] === '/request-restore'), false)
  assert.deepEqual(f.dispatches, [])
})

test('an agent can prepare a private request without GitHub and the owner can review it separately', async () => {
  const f = new Fixture()
  f.destination()
  f.login = 'other'
  f.yes = true
  const result = await restore(f.lab, '202', { ...restoreArgs, prepare: true })
  assert.equal(result.data.request, ticket)
  assert.deepEqual(f.calls.map(c => c[1]), ['/inventory', '/request-restore'])
  const job = { ...f.calls.at(-1)[2].data, id: ticket, kind: 'restore', result: 'requested', at: Date.now() }
  f.events.push(job)
  await assert.rejects(approve(f.lab, ticket), /owner/)
  f.login = 'owner'
  f.yes = false
  await assert.rejects(approve(f.lab, ticket), { exit: 3 })
  f.yes = true
  job.generation++
  await assert.rejects(approve(f.lab, ticket), /generation changed/)
  job.generation--
  job.at -= 3600_000
  await assert.rejects(approve(f.lab, ticket), /unclaimed/)
  job.at = Date.now()
  await approve(f.lab, ticket)
  job.result = 'running'
  await assert.rejects(approve(f.lab, ticket), /unclaimed/)
  assert.deepEqual(f.dispatches, [['actions/workflows/restore.yml/dispatches', { ref: 'main', inputs: { request: ticket, command: f.diagnostics.id } }]])
})

test('staging checks owner, switch and time bounds and cancels only the selected owner session', async () => {
  const f = new Fixture()
  f.yes = true
  f.settings.LAB_STAGING = 'false'
  await assert.rejects(staging(f.lab, 'start', {}), /disabled/)
  f.settings.LAB_STAGING = 'true'
  await assert.rejects(staging(f.lab, 'start', { minutes: '301' }), { exit: 2 })
  await staging(f.lab, 'start', {})
  assert.deepEqual(f.dispatches[0][1], { ref: 'main', inputs: { minutes: '300', command: f.diagnostics.id } })
  const run = { actor: { login: 'owner' }, path: '.github/workflows/staging.yml',
    status: 'in_progress', id: 42, run_attempt: 1, event: 'workflow_dispatch', head_branch: 'main' }
  f.active.push(run, { ...run, id: 43, actor: { login: 'stranger' } }, { ...run, id: 44, run_attempt: 2 })
  await assert.rejects(staging(f.lab, 'start', {}), /already active/)
  assert.equal((await staging(f.lab, 'status', {})).data.sessions.length, 1)
  await assert.rejects(staging(f.lab, 'stop', { run: '43' }), /Choose one/)
  await staging(f.lab, 'stop', { run: '42' })
  assert.deepEqual(f.calls.at(-1).slice(0, 2), ['actions/runs/42/cancel', 'POST'])
})

const disabled = f => {
  const request = f.request.bind(f)
  f.request = (host, path, opts) => {
    if (path !== '/alerts') return request(host, path, opts)
    assert.deepEqual(opts.absent, [409])
    return null
  }
}

test('without monitoring, health and status still list hosts and alerts explains the switch', async () => {
  const f = new Fixture()
  disabled(f)
  const result = await health(f.lab, 'health', false)
  assert.equal(result.exit, 0)
  assert.deepEqual([result.data.healthy, result.data.monitoring, result.data.hosts[0].status], [null, false, 'unmonitored'])
  assert.match(result.text, /Monitoring is off.*homelab feature enable monitoring/)
  assert.equal((await health(f.lab, 'health', true)).data.hosts[0].status, 'online')
  f.nodes[0].status = 'offline'
  assert.equal((await health(f.lab, 'health', true)).exit, 4)
  const waiting = new Fixture()
  disabled(waiting)
  waiting.rows.push({ name: 'pending', generation: 1, state: 'pending' })
  assert.equal((await health(waiting.lab, 'health', false)).exit, 4)
  assert.equal((await health(waiting.lab, 'status', false)).exit, 0)
  await assert.rejects(alerts(f.lab, 'list'), /Monitoring is off/)
})

test('pending security updates on a host come with the command that installs them', async () => {
  const f = new Fixture()
  f.state.active = ['first/security', 'first/management/security']
  const { text } = await health(f.lab, 'health', false)
  assert.equal(text.match(/apt-get dist-upgrade/g).length, 1)
  assert.match(text, /ssh root@first\.[\w.]+ 'apt-get update && apt-get dist-upgrade'/)
  f.state.active = ['first/disk']
  assert.doesNotMatch((await health(f.lab, 'health', false)).text, /apt-get/)
})

test('a missing live reader keeps the monitoring results', async () => {
  const f = new Fixture()
  f.lab.pdm = async () => { throw new Stop('The recovery vault has no read-only Datacenter Manager login.') }
  const result = await health(f.lab, 'health', true)
  assert.equal(result.exit, 4)
  assert.equal(result.data.hosts[0].status, 'healthy')
  assert.match(result.text, /Live check unavailable[\s\S]*no read-only Datacenter Manager login/)
  f.lab.pdm = async () => { throw new Stop('stop', 'cancelled', 130) }
  await assert.rejects(health(f.lab, 'health', true), { code: 'cancelled' })
})

test('the datacenter reader follows a rebuilt management VM and names what is missing', async () => {
  const f = new Fixture()
  const { HOMELAB_PDM_READER, HOMELAB_PVE_READERS } = process.env
  delete process.env.HOMELAB_PDM_READER
  delete process.env.HOMELAB_PVE_READERS
  try {
    const vault = 'r'.repeat(26), item = (id, at, state) => ({ id: id.repeat(26), title: 'Proxmox management reader ' + id.repeat(32), created_at: at, state })
    let items = [item('a', '2026-01-01T00:00:00Z'), item('b', '2026-02-01T00:00:00Z'), item('c', '2026-03-01T00:00:00Z', 'ARCHIVED')]
    let revoked = 'b', wrong = false
    f.lab.ownerVaults = async () => ({ recovery: vault })
    f.run = (tool, args) => {
      assert.equal(tool, 'op')
      if (args[1] === 'list') return JSON.stringify(items)
      const found = items.find(i => i.id === args[2])
      return JSON.stringify({ ...found, vault: { id: vault }, fields: [
        { label: 'username', value: wrong ? 'root@pam' : 'operations@pdm!agent' }, { label: 'password', value: found.id[0].repeat(36) }] })
    }
    f.request = async (host, path, opts) => {
      assert.deepEqual(opts.absent, [401])
      const used = opts.headers.Authorization.at(-1)
      f.calls.push(used)
      return used === revoked ? null : { data: [] }
    }
    await f.lab.pdm('resources/list')
    await f.lab.pdm('resources/list')
    assert.deepEqual(f.calls, ['b', 'a', 'a'])
    const fresh = () => { f.lab = Object.assign(new Lab(f, domain, repo, false), { ownerVaults: f.lab.ownerVaults }) }
    fresh(); wrong = true
    await assert.rejects(f.lab.pdm('resources/list'))
    fresh(); wrong = false; items = items.slice(2)
    await assert.rejects(f.lab.pdm('resources/list'), /archived/)
    fresh(); items = []
    await assert.rejects(f.lab.pdm('resources/list'), /has no read-only Datacenter Manager login[\s\S]*LAB_PLATFORM/)
    fresh(); items = [item('b', '2026-02-01T00:00:00Z')]
    await assert.rejects(f.lab.pdm('resources/list'), /refused every saved/)
  } finally { Object.assign(process.env, { HOMELAB_PDM_READER, HOMELAB_PVE_READERS }) }
})

test('switched-off power and backups are explained before any host login is read', async () => {
  const f = new Fixture()
  f.lab = new Lab(f, domain, repo, false, secret)
  f.settings.LAB_POWER = 'false'
  f.settings.LAB_VM_BACKUP = 'false'
  await assert.rejects(power(f.lab, 'vm', 'stop', 'delphi', { 'dry-run': true }), /Power commands are disabled[\s\S]*LAB_POWER/)
  await assert.rejects(restore(f.lab, '202', restoreArgs), /backups and restores are disabled[\s\S]*LAB_VM_BACKUP/)
  assert.ok(f.calls.every(([path]) => path === 'actions/variables'))
})

test('the final backup of a retired VM can be listed and restored', async () => {
  const f = new Fixture()
  f.destination()
  f.yes = true
  const final = snapshot.replace('12:30:10', '20:00:00')
  f.events.push({ kind: 'retire', at: Date.now(), source: 'first', generation: 2, result: 'prepared', snapshot: final },
    { kind: 'retire', at: Date.now(), source: 'first', generation: 2, result: 'deleted', snapshot: final })
  const list = await backups(f.lab, 'list', {})
  assert.deepEqual(list.data.points.map(p => [p.snapshot, p.final]), [[final, true], [snapshot, false]])
  assert.match(list.text, /final, VM retired/)
  await restore(f.lab, '202', { ...restoreArgs, source: undefined, snapshot: final })
  assert.equal(f.calls.find(c => c[1] === '/request-restore')[2].data.snapshot, final)
  await assert.rejects(restore(f.lab, '555', { ...restoreArgs, source: undefined, snapshot: undefined }), /No backup of VM 555/)
})
