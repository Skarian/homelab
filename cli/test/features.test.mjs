import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { parse } from 'yaml'
import { completion, featureNames, help, parse as command } from '../dist/commands.mjs'
import { featureEnable, featureList, features, placed } from '../dist/features.mjs'
import { Stop } from '../dist/io.mjs'
import { Lab } from '../dist/lab.mjs'
import { Providers, domain } from './providers.mjs'

const root = new URL('../../', import.meta.url)
const starter = readFileSync(new URL('../starter/placement.tf', import.meta.url), 'utf8').replace(/\r\n/g, '\n')
const base = '1'.repeat(40), tree = '2'.repeat(40), head = '3'.repeat(40)
const on = (management, backup) => starter.replace('management = null', 'management = ' + JSON.stringify(management))
  .replace('backup     = null', 'backup     = ' + JSON.stringify(backup))

// A finished, active lab with one enrolled host. Variables carry the time of
// their last change and runs their start, as on GitHub.
class Active extends Providers {
  clock = Date.parse('2026-12-20T00:00:00Z')
  updated = {}
  placement = starter
  runs = []
  dispatches = []
  inventory = [{ name: 'first', state: 'verified', generation: 1 }]
  tick() { return new Date(this.clock += 60_000).toISOString() }
  deploy(props = {}) {
    const run = { id: this.runs.length + 5001, event: 'push', head_branch: 'main', head_sha: base, path: '.github/workflows/deploy.yml',
      status: 'completed', conclusion: 'success', run_attempt: 1, actor: { login: 'owner' }, display_title: 'Deploy',
      created_at: this.tick(), jobs: ['deploy (deploy)'], ...props }
    this.runs.unshift(run)
    return run
  }
  github(path, method, data) {
    if (method !== 'GET' && this.failWrite?.(path, data)) throw new Stop('HTTP 503', 'provider')
    if (path === 'commits/main') return { sha: base, commit: { tree: { sha: tree } } }
    if (path === 'contents/terraform/placement.tf')
      return { type: 'file', encoding: 'base64', content: Buffer.from(this.reading ?? this.placement).toString('base64') }
    if (this.live) {
      if (path === 'actions/variables' && !data) return { total_count: Object.keys(this.repoVars).length,
        variables: Object.entries(this.repoVars).map(([name, value]) => ({ name, value, updated_at: this.updated[name] ?? '2026-12-01T00:00:00Z' })) }
      const flag = /^actions\/variables(?:\/(LAB_\w+))?$/.exec(path)
      if (flag && data) {
        assert.equal(method, flag[1] ? 'PATCH' : 'POST')
        assert.equal(Object.hasOwn(this.repoVars, data.name), method === 'PATCH')
        this.writes.push(data.name + '=' + data.value)
        this.repoVars[data.name] = data.value
        this.updated[data.name] = this.tick()
        if (this.lostWrite === data.name) { this.lostWrite = undefined; throw new Stop('socket closed', 'provider') }
        return {}
      }
      if (flag?.[1]) {
        if (!Object.hasOwn(this.repoVars, flag[1])) throw new Stop('HTTP 404', 'provider')
        return { value: this.repoVars[flag[1]] }
      }
      if (path === 'actions/workflows/deploy.yml/runs') return { workflow_runs: this.runs }
      if (path === 'actions/workflows/deploy.yml/dispatches') {
        if (this.dispatchError) throw this.dispatchError
        this.dispatches.push(data.inputs.backup_setup)
        const run = this.deploy({ event: 'workflow_dispatch', inputs: data.inputs, conclusion: this.outcome ?? 'success' })
        if (this.lostDispatch) { this.lostDispatch = false; throw new Stop('socket closed', 'provider') }
        return { workflow_run_id: run.id }
      }
      const run = /^actions\/runs\/(5\d+)(\/jobs)?$/.exec(path)
      if (run) {
        const found = this.runs.find(r => r.id === Number(run[1]))
        if (this.dropped) throw new Stop('offline', 'cancelled')
        if (!run[2]) return found
        const jobs = found.jobs.map(name => ({ name: 'homelab / ' + name, conclusion: found.conclusion }))
        return { jobs, total_count: jobs.length }
      }
    }
    if (path === 'pulls') return method === 'GET' ? this.pull ? [this.pull] : [] : this.pull = { number: 7, base: { ref: 'main' },
      head: { ref: data.head, sha: head, repo: { full_name: this.repo } } }
    if (path.startsWith('git/matching-refs/')) return this.ref ? [this.ref] : []
    if (path === 'commits/' + head) return { parents: [{ sha: base }], files: [{ filename: 'terraform/placement.tf' }] }
    if (path === 'git/trees') { this.proposed = data.tree[0]; return { sha: tree } }
    if (path === 'git/commits') return { sha: head }
    if (path === 'git/refs') return this.ref = { ref: data.ref, object: { sha: data.sha, type: 'commit' } }
    return super.github(path, method, data)
  }
  run(tool, args, opts) {
    if (tool === 'gh' && args[0] === 'run') return 'Refusing to silently initialize an empty backup location'
    if (tool === 'op' && args[0] === 'read' && !args[1].endsWith('/public key')) return 'operations'
    // The real op also accepts a vault name.
    if (tool === 'op') args = args.map((a, i) => args[i - 1] === '--vault' && this.vaults.find(v => v.name === a)?.id || a)
    const file = args.find(a => a.includes('placement.tf?ref='))
    this.reading = file?.endsWith(head) ? this.proposed.content : undefined
    return super.run(tool, args, opts)
  }
  request(host, path, opts) {
    if (path === '/inventory') return { domain, hosts: this.inventory }
    if (host === 'first.' + domain) throw new Stop('unreachable', 'provider')
    return super.request(host, path, opts)
  }
  async lab() { return Lab.open(this, this.repo) }
  async enable(name, args = {}) { return featureEnable(await this.lab(), name, { repo: this.repo, ...args }) }
  async list() { return Object.fromEntries((await featureList(await this.lab())).data.features.map(f => [f.name, f])) }
  switches() { return Object.fromEntries(Object.entries(this.repoVars).filter(([k]) => /^LAB_/.test(k) && !['LAB_ENABLED', 'LAB_DOMAIN'].includes(k))) }
}

async function active(t, placement = starter) {
  for (const key of ['HOMELAB_DOMAIN', 'HOMELAB_REPO', 'HOMELAB_OPERATIONS_TOKEN', 'OPERATIONS_TOKEN', 'HOMELAB_PDM_READER', 'HOMELAB_PVE_READERS'])
    delete process.env[key]
  const p = new Active(t)
  await p.execute()
  p.active()
  p.live = true
  p.placement = placement
  p.deploy()
  p.writes = []
  p.prompts = []
  return p
}

test('feature switches, needs and sizes match the workflows and Terraform', () => {
  assert.deepEqual(Object.keys(features), featureNames)
  const read = path => readFileSync(new URL(path, root), 'utf8')
  const deploy = read('.github/workflows/deploy.yml')
  for (const [name, f] of Object.entries(features)) if (f.deploy) assert.match(deploy + read('deploy/commission.py'), new RegExp('\\b' + f.flag + '\\b'), name)
  assert.match(read('.github/workflows/power.yml'), /LAB_PLATFORM == 'true' && vars.LAB_POWER == 'true'/)
  assert.match(read('.github/workflows/staging.yml'), /vars.LAB_STAGING == 'true'/)
  assert.deepEqual(parse(deploy).on.workflow_dispatch.inputs.backup_setup.options, ['verify', 'initialize', 'recover-fenced'])
  const vm = read('terraform/platform.tf')
  assert.match(vm, /management = .*memory = 2048, size = 24/)
  assert.match(vm, /backup .*memory = 4096, size = 32/)
  assert.deepEqual(placed(starter), { management: undefined, backup: undefined })
  assert.deepEqual(placed(read('terraform/placement.tf')), { management: undefined, backup: undefined })
  assert.throws(() => placed('locals {}'), /Could not read the management host/)
  assert.deepEqual(command(['feature', 'enable', 'sso', '--host', 'first']).parts, ['sso'])
  assert.throws(() => command(['feature', 'enable', 'sso', '--yes']), /Usage/)
  assert.match(help('feature enable').text, /vm-backup/)
  for (const shell of ['bash', 'zsh', 'fish', 'powershell']) assert.match(completion(shell).text, /feature enable.*vm-backup/s)
})

test('feature list explains what is on, what waits for Deploy and what is missing without reading a vault', async t => {
  const p = await active(t)
  p.run = (run => (tool, ...rest) => { assert.notEqual(tool, 'op'); return run(tool, ...rest) })(p.run.bind(p))
  let rows = await p.list()
  assert.equal(rows['vm-backup'].status, 'off')
  assert.deepEqual(rows['vm-backup'].missing, ['dashboards', 'a host for the backup VM'])
  assert.deepEqual(rows.monitoring.missing, [])
  assert.deepEqual(rows.staging.missing, ['homelab init --staging'])
  p.placement = on('first', 'first')
  p.repoVars.LAB_DASHBOARDS = 'true'
  p.updated.LAB_DASHBOARDS = p.tick()
  assert.equal((await p.list()).dashboards.status, 'waiting for Deploy')
  // Neither a tunnel-only run nor a host trial deploys the fleet.
  p.deploy({ jobs: ['tunnels'] })
  p.deploy({ jobs: ['deploy (deploy)', 'cleanup'] })
  p.deploy({ display_title: 'Live trial 1' })
  assert.equal((await p.list()).dashboards.status, 'waiting for Deploy')
  p.deploy()
  rows = await p.list()
  assert.equal(rows.dashboards.status, 'on')
  assert.deepEqual(rows['vm-backup'].missing, [])
  p.repoVars.LAB_ENABLED = 'false'
  assert.ok((await p.list()).monitoring.missing.includes('homelab activate'))
  assert.deepEqual(p.writes, [])
})

test('a missing VM placement opens one pull request, changes no switch and resumes after the merge', async t => {
  const p = await active(t)
  const plan = await p.enable('vm-backup', { 'dry-run': true })
  assert.deepEqual(plan.data.place, ['backup'])
  p.decline = 'Open this pull request'
  await assert.rejects(p.enable('vm-backup'), /Cancelled/)
  assert.deepEqual(p.writes, [])
  p.decline = undefined
  const result = await p.enable('vm-backup')
  assert.equal(result.data.url, 'https://github.com/owner/homelab/pull/7')
  assert.match(result.text, /Merging starts a Deploy[\s\S]*homelab feature enable vm-backup --repo owner\/homelab again/)
  assert.equal(p.proposed.path, 'terraform/placement.tf')
  assert.equal(p.proposed.content, starter.replace('backup     = null', 'backup     = "first"'))
  assert.deepEqual((await p.enable('vm-backup')).data, result.data)
  assert.deepEqual(p.switches(), {})
  // The merge starts a Deploy, which must finish before the switches change.
  p.placement = p.proposed.content
  p.deploy({ status: 'in_progress', conclusion: null })
  await assert.rejects(p.enable('vm-backup'), /A Deploy is running at .*Nothing was changed/)
  Object.assign(p.runs[0], { status: 'completed', conclusion: 'success' })
  const done = await p.enable('vm-backup')
  assert.equal(done.data.enabled, true)
  assert.deepEqual(p.dispatches, ['initialize'])
  assert.deepEqual(p.switches(), { LAB_DASHBOARDS: 'true', LAB_VM_BACKUP: 'true' })
  const before = p.snapshot()
  assert.match((await p.enable('vm-backup')).text, /already on/)
  assert.deepEqual(p.snapshot(), before)
  assert.deepEqual(p.dispatches, ['initialize'])
  await assert.rejects(p.enable('vm-backup', { host: 'second' }), /already assigned to first/)
})

test('placement refuses unknown hosts, full hosts and an ambiguous choice', async t => {
  const p = await active(t)
  await assert.rejects(p.enable('platform', { host: 'other' }), /has not finished enrollment/)
  await assert.rejects(p.enable('monitoring', { host: 'first' }), /does not run a VM/)
  const request = p.request.bind(p)
  let ram = 5
  p.reader = async () => {}
  p.inventory[0] = { ...p.inventory[0], address: '100.64.0.2', ca: '-----BEGIN CERTIFICATE-----' }
  const lab = await p.lab()
  lab.reader = async () => 'token'
  p.request = (host, path, opts) => {
    if (host !== 'first.' + domain) return request(host, path, opts)
    const reply = { status: { cpuinfo: { cpus: 4 }, memory: { total: ram * 1024 ** 3 } }, qemu: [], lxc: [],
      storage: [{ storage: 'local-lvm', active: 1, avail: 50 * 1024 ** 3, total: 99 * 1024 ** 3 }] }[path.split('/').pop()]
    return { data: reply }
  }
  await assert.rejects(featureEnable(lab, 'vm-backup', {}), /first has 3.0 GiB of unassigned RAM and the backup VM needs 4.0 GiB/)
  ram = 16
  await assert.rejects(featureEnable(lab, 'vm-backup', {}), /50.0 GiB free .* needs 96.0 GiB/)
  assert.equal((await featureEnable(lab, 'platform', { 'dry-run': true })).data.host, 'first')
  assert.deepEqual(p.writes, [])
})

test('an inactive lab, unfinished setup or a declined plan changes nothing', async t => {
  const p = await active(t, on('first', 'first'))
  p.decline = 'Make these changes'
  await assert.rejects(p.enable('vm-backup'), /Cancelled/)
  p.decline = undefined
  await assert.rejects(p.enable('nothing'), /Choose one of dashboards/)
  await assert.rejects(p.enable('staging'), /homelab init --staging/)
  const { OP_VAULT } = p.envs.production.variables
  delete p.envs.production.variables.OP_VAULT
  await assert.rejects(p.enable('monitoring'), /OP_VAULT\. Run homelab init/)
  Object.assign(p.envs.production.variables, { OP_VAULT, LAB_SSO: 'true' })
  await assert.rejects(p.enable('monitoring'), /LAB_SSO from the production environment/)
  delete p.envs.production.variables.LAB_SSO
  const drive = p.item(0, 'vm-backup').fields.find(f => f.label === 'rclone-config')
  const { value } = drive
  drive.value = ''
  await assert.rejects(p.enable('vm-backup'), /vm-backup\/rclone-config/)
  drive.value = value
  Object.defineProperty(p, 'interactive', { get: () => false })
  await assert.rejects(p.enable('monitoring'), /Approval required/)
  await assert.rejects(p.enable('monitoring', { 'allow-vaults': true }), { code: 'input_required' })
  assert.deepEqual((await p.enable('monitoring', { 'allow-vaults': true, 'dry-run': true })).data.turnOn, ['LAB_MONITORING'])
  p.repoVars.LAB_ENABLED = 'false'
  await assert.rejects(p.enable('monitoring'), /Run homelab activate/)
  assert.deepEqual(p.writes, [])
})

test('a failed Deploy restores every switch from this request and the next attempt initializes again', async t => {
  const p = await active(t, on('first', 'first'))
  p.outcome = 'failure'
  await assert.rejects(p.enable('vm-backup'), error => {
    assert.match(error.message, /silently initialize/)
    assert.match(error.message, /Set LAB_VM_BACKUP, LAB_DASHBOARDS back to false, so other deploys work as before/)
    assert.match(error.message, /run homelab feature enable vm-backup --repo owner\/homelab again/)
    return true
  })
  assert.deepEqual(p.switches(), { LAB_DASHBOARDS: 'false', LAB_VM_BACKUP: 'false' })
  p.outcome = undefined
  await p.enable('vm-backup')
  // Working features stay on when a later one fails.
  p.outcome = 'failure'
  await assert.rejects(p.enable('platform'), /Set LAB_PLATFORM back to false/)
  assert.deepEqual(p.switches(), { LAB_DASHBOARDS: 'true', LAB_VM_BACKUP: 'true', LAB_PLATFORM: 'false' })
  assert.deepEqual(p.dispatches, ['initialize', 'initialize', 'verify'])
  // Say so when the switch cannot be put back.
  p.failWrite = (path, data) => data?.value === 'false'
  await assert.rejects(p.enable('monitoring'), /LAB_MONITORING may still be true.*other deploys can fail/)
})

test('an unknown outcome keeps the switches, says so, and the same command follows or repeats the Deploy', async t => {
  const p = await active(t, on('first', 'first'))
  p.lostDispatch = true
  await assert.rejects(p.enable('vm-backup'), { code: 'unconfirmed', message: /Could not confirm that Deploy started[\s\S]*LAB_DASHBOARDS, LAB_VM_BACKUP are still true/ })
  Object.assign(p.runs[0], { status: 'in_progress', conclusion: null })
  const { data } = await p.enable('vm-backup', { 'dry-run': true })
  assert.deepEqual([data.turnOn, data.backupSetup], [[], undefined])
  const confirm = p.confirm.bind(p)
  p.confirm = async (...args) => { await confirm(...args); Object.assign(p.runs[0], { status: 'completed', conclusion: 'success' }) }
  assert.equal((await p.enable('vm-backup')).data.enabled, true)
  assert.deepEqual(p.dispatches, ['initialize'])

  const q = await active(t, on('first', 'first'))
  q.dropped = false
  const wait = q.log.bind(q)
  q.log = text => { if (text.startsWith('Deploy is running')) q.dropped = true; wait(text) }
  q.outcome = 'failure'
  await assert.rejects(q.enable('vm-backup'), /Could not confirm the result of Deploy/)
  assert.equal(q.switches().LAB_VM_BACKUP, 'true')
  q.dropped = false
  q.log = wait
  q.outcome = undefined
  assert.equal((await q.enable('vm-backup')).data.backupSetup, undefined)
  assert.deepEqual(q.dispatches, ['initialize', 'initialize'])
})

test('interrupted switch writes and a refused dispatch leave a stated, recoverable state', async t => {
  for (const flag of ['LAB_DASHBOARDS', 'LAB_VM_BACKUP']) {
    const p = await active(t, on('first', 'first'))
    p.lostWrite = flag
    assert.equal((await p.enable('vm-backup')).data.enabled, true)
    const q = await active(t, on('first', 'first'))
    q.failWrite = (path, data) => data?.name === flag && data.value === 'true'
    await assert.rejects(q.enable('vm-backup'), /503/)
    assert.ok(Object.values(q.switches()).every(v => v === 'false'))
    assert.deepEqual(q.dispatches, [])
    q.failWrite = undefined
    await q.enable('vm-backup')
  }
  const p = await active(t, on('first', 'first'))
  p.dispatchError = new Stop('HTTP 403', 'provider')
  await assert.rejects(p.enable('monitoring'), /Set LAB_MONITORING back to false/)
  assert.deepEqual(p.switches(), { LAB_MONITORING: 'false' })
})

test('power needs no Deploy once the platform works, and monitoring explains muted email', async t => {
  const p = await active(t, on('first', 'first'))
  const result = await p.enable('power')
  assert.deepEqual(p.writes.filter(w => w.startsWith('LAB_')), ['LAB_DASHBOARDS=true', 'LAB_PLATFORM=true', 'LAB_POWER=true'])
  assert.match(result.text, /homelab vm stop VM --dry-run --repo owner\/homelab/)
  p.repoVars.LAB_POWER = 'false'
  await p.enable('power')
  assert.deepEqual(p.dispatches, ['verify'])
  assert.match((await p.enable('monitoring')).text, /muted[\s\S]*homelab alerts resume --repo owner\/homelab/)
  assert.deepEqual(p.dispatches, ['verify', 'verify'])
})

test('owner sign-in reviews the Tailscale rules before its switch and Deploy', async t => {
  const p = await active(t, on('first', 'first'))
  p.decline = 'Apply these Tailscale changes'
  await assert.rejects(p.enable('sso'), /Cancelled/)
  assert.deepEqual(p.switches(), {})
  p.decline = undefined
  await p.enable('sso')
  assert.match(p.policy, /homelab-idp/)
  assert.equal(p.preferences.magicDNS, true)
  assert.ok(p.writes.indexOf('policy') < p.writes.indexOf('LAB_SSO=true'))
  assert.equal(p.prompts.filter(v => v.includes('Tailscale API key')).length, 2)
  const before = p.snapshot()
  await p.enable('sso')
  assert.equal((await p.execute('credentials status')).data.gaps.length, 0)
  assert.deepEqual(p.snapshot(), before)
})
