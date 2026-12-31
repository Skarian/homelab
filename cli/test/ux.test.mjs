import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { PassThrough, Writable } from 'node:stream'
import { stripVTControlCharacters } from 'node:util'
import { IO, safe, safeStyled } from '../dist/io.mjs'
import { commands, help, parse } from '../dist/commands.mjs'
import { badge, bytes, duration, fields, heading, table } from '../dist/output.mjs'
import { Lab } from '../dist/lab.mjs'
import { alerts, describeIncident, health } from '../dist/health.mjs'
import { capacity, devices, hosts, inspectHost, vms } from '../dist/inventory.mjs'
import { backups, power, restore, staging } from '../dist/actions.mjs'
import { enrollment } from '../dist/enrollment.mjs'
import { usb } from '../dist/usb.mjs'
import { doctor } from '../dist/doctor.mjs'
import { installRelease, releaseInfo } from '../dist/update.mjs'
import { Providers, domain } from './providers.mjs'
import { Standalone } from './rehearsal/github.mjs'
import { remember } from '../dist/repository.mjs'

const nativeEnv = process.env
const fixtureKeys = [
  'HOMELAB_DOMAIN', 'HOMELAB_REPO', 'HOMELAB_OPERATIONS_TOKEN', 'OPERATIONS_TOKEN',
  'HOMELAB_PVE_READERS', 'HOMELAB_PDM_READER', 'TERM', 'NO_COLOR',
]
const initialFixtures = Object.fromEntries(fixtureKeys.map(k => [k, process.env[k]]))

// Mutate only the specified keys on the native process.env object and restore
// them afterwards, preserving Windows case-insensitive PATH/Path lookups.
async function withEnv(overrides, fn) {
  const saved = new Map()
  for (const [key, value] of Object.entries(overrides)) {
    saved.set(key, process.env[key])
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

async function withTTY(fn) {
  const input = new PassThrough()
  let screen = ''
  const output = new Writable({ write(chunk, _enc, done) { screen += chunk.toString(); done() } })
  input.isTTY = output.isTTY = true
  input.setRawMode = () => {}
  output.columns = 120
  const stdin = Object.getOwnPropertyDescriptor(process, 'stdin')
  const stderr = Object.getOwnPropertyDescriptor(process, 'stderr')
  const send = (...keys) => {
    let i = 0
    const next = () => {
      if (i >= keys.length) return
      setTimeout(() => { input.write(keys[i++]); next() }, 15)
    }
    next()
  }
  Object.defineProperty(process, 'stdin', { configurable: true, value: input })
  Object.defineProperty(process, 'stderr', { configurable: true, value: output })
  try {
    const result = await fn({ io: new IO(), send, screen: () => screen })
    return result
  } finally {
    Object.defineProperty(process, 'stdin', stdin)
    Object.defineProperty(process, 'stderr', stderr)
    input.destroy()
  }
}

test('Clack draws repeated frames while a real subprocess is running and releases the line for the next prompt', async () => {
  await withEnv({ CI: undefined, TERM: 'xterm-256color' }, async () => {
    await withTTY(async ({ io, screen, send }) => {
      const label = 'Checking the test account'
      const child = () => io.run('node', ['-e', 'setTimeout(() => {}, 850)'], { activity: label })
      await io.stage(label, child)
      const first = stripVTControlCharacters(screen())
      assert.ok(first.split(label).length >= 3, first)
      assert.match(first, /\[0s\]/)
      await child()
      const second = stripVTControlCharacters(screen()).slice(first.length)
      assert.ok(second.split(label).length >= 3, second)
      const stopped = screen()
      await new Promise(resolve => setTimeout(resolve, 200))
      assert.equal(screen(), stopped)
      send('y')
      await io.confirm('Continue?')
      io.nonInteractive = true
      const quiet = screen()
      await child()
      assert.equal(screen(), quiet)
    })
  })
})

test('real Clack prompts enforce default-deny confirm, arrow-key select, defaults and hidden passwords', async () => {
  await withTTY(async ({ io, send }) => {
    send('\r')
    await assert.rejects(io.confirm('Apply changes?'), { code: 'cancelled', exit: 130 })
  })
  await withTTY(async ({ io, send }) => {
    send('y')
    await io.confirm('Apply changes?')
    send('\x1b[D', '\r')
    await io.confirm('Confirm second prompt?')
  })
  await withTTY(async ({ io, send }) => {
    send('\x03')
    await assert.rejects(io.confirm('Apply changes?'), { code: 'cancelled', exit: 130 })
  })
  await withTTY(async ({ io, send }) => {
    send('\x1b[B', '\r')
    const picked = await io.choose('Pick domain', [
      { value: 'one.example', label: 'one.example' },
      { value: 'two.example', label: 'two.example', hint: 'active' },
    ])
    assert.equal(picked, 'two.example')
  })
  await withTTY(async ({ io, send }) => {
    send('\r')
    const email = await io.ask('Email for alerts', { defaultValue: 'owner@example.test', placeholder: 'owner@example.test' })
    assert.equal(email, 'owner@example.test')
  })
  await withTTY(async ({ io, send, screen }) => {
    const secret = 'github_pat_super_secret_token_value'
    send(secret, '\r')
    const token = await io.ask('Paste token', { hidden: true })
    assert.equal(token, secret)
    assert.equal(screen().includes(secret), false)
  })
})

test('repository prompt validates the name Enter will select for new, taken and interrupted labs', { timeout: 5000 }, async t => {
  for (const scenario of ['new', 'taken', 'resume']) {
    const p = new Standalone(t)
    p.created = scenario !== 'new'
    if (scenario === 'resume') {
      p.repo = 'owner/second-lab'
      remember(p, p.repo, p.repoId, true)
    }
    await withTTY(async ({ io, send, screen }) => {
      p.ask = (message, options) => {
        if (scenario === 'taken') send('\r', 'second-lab', '\r')
        else send('\r')
        return io.ask(message, options)
      }
      const { data } = await p.execute('init', { 'dry-run': true })
      assert.equal(data.repo, scenario === 'new' ? 'owner/homelab-config' : 'owner/second-lab')
      assert.equal(data.create, scenario !== 'resume')
      const rendered = stripVTControlCharacters(screen())
      assert.ok(rendered.includes(scenario === 'resume' ? '(default second-lab)' : '(default homelab-config)'))
      assert.equal(rendered.includes('already exists'), scenario === 'taken')
      assert.doesNotMatch(rendered, /Use letters, numbers/)
    })
  }
})

test('help groups commands by task and unknown commands suggest close matches without echoing secrets', () => {
  const root = help('').text
  for (const group of ['Set up your lab', 'Install and enroll a host', 'Monitor your lab', 'Hosts', 'Virtual machines', 'Backups and recovery'])
    assert.ok(root.includes(group), group)
  assert.throws(() => parse(['vm', 'shutdown', 'delphi']), /Did you mean homelab vm stop/)
  assert.throws(() => parse(['hosts']), /Did you mean homelab host list/)
  assert.throws(() => parse(['setup']), /Did you mean homelab init/)
  assert.throws(() => parse(['secret-token-value']), err => {
    assert.equal(err.exit, 2)
    assert.equal(err.message.includes('secret-token-value'), false)
    return true
  })
})

test('human formatting helpers and zero-host screens give clear guidance instead of raw values', async () => {
  assert.equal(duration(438291), '5d 1h')
  assert.equal(duration(125), '2m 5s')
  assert.equal(bytes(1524629504), '1.42 GiB')
  assert.equal(table(['A', 'B'], [], 'Nothing enrolled yet.'), 'Nothing enrolled yet.')

  const io = new IO()
  io.json = io.nonInteractive = true
  await withEnv({
    HOMELAB_DOMAIN: 'example.test', HOMELAB_REPO: 'owner/lab', HOMELAB_OPERATIONS_TOKEN: 'op-token-value',
    HOMELAB_PVE_READERS: JSON.stringify({ 'first:g1': 'reader-token-value-12345678901234567890' }),
  }, async () => {
    io.request = async (_host, path) => {
      if (path === '/inventory') return { domain: 'example.test', hosts: [] }
      if (path === '/alerts') return { enabled: false, active: [], history: [], jobs: {}, reports: {}, backups: {} }
      if (path === '/history') return []
      return { data: {} }
    }
    const lab = await Lab.open(io)
    const status = await health(lab, 'status', false)
    assert.equal(status.exit, 0)
    assert.match(status.text, /no hosts enrolled yet/i)
    assert.match(status.text, /hosts\.json/)
    assert.doesNotMatch(status.text, /No entries/)

    const h = await health(lab, 'health', false)
    assert.equal(h.exit, 4)

    const hostList = await hosts(lab)
    assert.match(hostList.text, /hosts\.json/)

    const cap = await capacity(lab)
    assert.match(cap.text, /No hosts are enrolled yet/)

    const vmList = await vms(lab)
    assert.match(vmList.text, /No VMs found/)

    const backupList = await backups(lab, 'list', {})
    assert.match(backupList.text, /No successful backups recorded yet/)

    const alertList = await alerts(lab, 'list')
    assert.match(alertList.text, /No alert history recorded yet/)
  })
})

test('power dry-run renders readable guest table while preserving exact confirmation token and human host uptime', async () => {
  const GiB = 1024 ** 3
  const ca = '-----BEGIN CERTIFICATE-----\nfixture'
  const io = new IO()
  io.json = io.nonInteractive = true
  await withEnv({
    HOMELAB_DOMAIN: 'example.test', HOMELAB_REPO: 'owner/lab', HOMELAB_OPERATIONS_TOKEN: 'op-token-value',
    HOMELAB_PVE_READERS: JSON.stringify({ 'first:g1': 'reader-token-value-12345678901234567890' }),
  }, async () => {
    io.request = async (host, path) => {
      if (host === 'enroll.example.test') {
        if (path === '/inventory') return { domain: 'example.test', hosts: [{ name: 'first', generation: 1, state: 'verified', address: '100.64.0.2', ca }] }
        if (path === '/history') return [{ kind: 'backup', at: Date.now(), source: 'first', generation: 1, result: 'success', snapshot: 'vm/202/2026-12-23T02:32:41Z' }]
      }
      if (path.endsWith('/status')) return { data: { cpuinfo: { cpus: 8, model: 'Xeon' }, memory: { total: 16 * GiB }, kversion: '6.8', uptime: 438291 } }
      if (path.endsWith('/qemu')) return { data: [{ vmid: 202, name: 'delphi', status: 'running', cpus: 2, maxmem: 2 * GiB, uptime: 438291 }] }
      if (path.endsWith('/lxc')) return { data: [] }
      if (path.endsWith('/pending')) return { data: [] }
      if (path.endsWith('/config')) return { data: { onboot: 1 } }
      if (path.endsWith('/tasks?source=active')) return { data: [] }
      return { data: {} }
    }
    const lab = await Lab.open(io)
    const inspected = await inspectHost(lab, 'first')
    assert.match(inspected.text, /5d 1h/)
    const dry = await power(lab, 'host', 'shutdown', 'first', { 'dry-run': true })
    assert.match(dry.text, /STARTS ON BOOT/)
    assert.doesNotMatch(dry.text, /onboot1/)
    assert.deepEqual(dry.data.guests, ['202:delphi:running:onboot1'])
    assert.match(dry.text, /homelab host shutdown first --confirm/)
  })
})

test('interactive backup restore and staging stop use choices instead of requiring manual copy-paste', async () => {
  const ca = '-----BEGIN CERTIFICATE-----\nfixture'
  const GiB = 1024 ** 3
  const io = new IO()
  await withEnv({
    HOMELAB_DOMAIN: 'example.test', HOMELAB_REPO: 'owner/lab', HOMELAB_OPERATIONS_TOKEN: 'op-token-value',
    HOMELAB_PVE_READERS: JSON.stringify({ 'first:g1': 'reader-token-value-12345678901234567890' }),
  }, async () => {
    Object.defineProperty(io, 'interactive', { get: () => true })
    const chosen = []
    io.choose = async (msg, opts) => { chosen.push(msg); return opts[0].value }
    io.ask = async msg => msg.includes('VM ID') ? '402' : 'local-lvm'
    io.confirm = async () => {}
    io.note = () => {}
    io.request = async (host, path) => {
      if (host === 'enroll.example.test') {
        if (path === '/inventory') return { domain: 'example.test', hosts: [{ name: 'first', generation: 1, state: 'verified', address: '100.64.0.2', ca }] }
        if (path === '/history') return [{ kind: 'backup', at: Date.now(), source: 'first', generation: 1, result: 'success', snapshot: 'vm/202/2026-12-23T02:32:41Z' }]
        if (path === '/request-restore') return { id: 'a'.repeat(32) }
      }
      if (path.endsWith('/qemu')) return { data: [{ vmid: 202, name: 'delphi', status: 'running', cpus: 2, maxmem: 2 * GiB, uptime: 100 }] }
      return { data: {} }
    }
    const lab = await Lab.open(io)
    const prepared = await restore(lab, 'delphi', { prepare: true })
    assert.equal(prepared.data.destination, 'first')
    assert.equal(prepared.data.snapshot, 'vm/202/2026-12-23T02:32:41Z')
    assert.equal(chosen.length, 2)
    assert.match(chosen[0], /destination host/i)
    assert.match(chosen[1], /backup snapshot/i)

    io.run = (_tool, args) => {
      const route = args[7].replace(/^repos\/owner\/lab\/?/, '').split('?')[0]
      if (route === '/user') return JSON.stringify({ login: 'owner' })
      if (!route) return JSON.stringify({ permissions: { admin: true }, owner: { login: 'owner' }, full_name: 'owner/lab', default_branch: 'main' })
      if (route === 'actions/variables') return JSON.stringify({ total_count: 1, variables: [{ name: 'LAB_DOMAIN', value: 'example.test' }] })
      if (route === 'actions/workflows/staging.yml') return JSON.stringify({ path: '.github/workflows/staging.yml', state: 'active' })
      if (route === 'actions/workflows/staging.yml/runs') return JSON.stringify({ workflow_runs: [
        { id: 101, status: 'in_progress', head_branch: 'main', event: 'workflow_dispatch', path: '.github/workflows/staging.yml', actor: { login: 'owner' }, run_attempt: 1, created_at: '2026-12-28T12:00:00Z' },
        { id: 102, status: 'queued', head_branch: 'main', event: 'workflow_dispatch', path: '.github/workflows/staging.yml', actor: { login: 'owner' }, run_attempt: 1, created_at: '2026-12-28T12:05:00Z' },
      ] })
      if (route === 'actions/runs/101/cancel') return ''
      return '{}'
    }
    const stopped = await staging(lab, 'stop', {})
    assert.equal(stopped.data.run, 101)
    assert.equal(chosen.some(m => /staging run/i.test(m)), true)
  })
})

test('enrollment zero-host status and USB preview render clear human guidance', async () => {
  const io = new IO()
  io.json = true
  io.request = async () => [{
    tag_name: 'homelab-usb-' + 'a'.repeat(40), target_commitish: 'a'.repeat(40), draft: false, prerelease: false,
    assets: [{ name: 'homelab-installer.iso', size: 1524629504, state: 'uploaded',
      browser_download_url: 'https://github.com/Skarian/homelab/releases/download/homelab-usb-' + 'a'.repeat(40) + '/homelab-installer.iso',
      digest: 'sha256:' + 'b'.repeat(64) }],
  }]
  const preview = await usb(io, 'download', 'preview.iso', true)
  assert.match(preview.text, /1\.42 GiB/)
  assert.match(preview.text, /separate step/)

  await withEnv({
    HOMELAB_DOMAIN: undefined, HOMELAB_OPERATIONS_TOKEN: undefined,
    OPERATIONS_TOKEN: undefined, HOMELAB_PVE_READERS: undefined, HOMELAB_PDM_READER: undefined,
  }, async () => {
    const eio = new IO()
    eio.json = true
    const vault = 'v'.repeat(26), recovery = 'r'.repeat(26)
    eio.run = (tool, args) => {
      if (tool === 'gh') {
        if (args[7].endsWith('/LAB_DOMAIN')) return JSON.stringify({ value: 'example.test' })
        return JSON.stringify({ total_count: 2, variables: [{ name: 'LAB_DOMAIN', value: 'example.test' }, { name: 'RECOVERY_VAULT_ID', value: recovery }] })
      }
      if (args[0] === 'item') return JSON.stringify({ title: 'homelab-setup', vault: { id: vault },
        fields: [{ label: 'receipts', value: JSON.stringify({ target: { repo: 'owner/lab', domain: 'example.test' }, binding: { lab: vault, recovery } }) }] })
      return 'deploy-token-secret'
    }
    eio.request = async () => ({ domain: 'example.test', open: false, locked: false, hosts: [] })
    const status = await enrollment(eio, 'status', { repo: 'owner/lab', 'allow-providers': true, 'allow-vaults': true })
    assert.match(status.text, /No hosts are declared in hosts\.json yet/)
  })
})

test('safe strips all escapes while safeStyled preserves trusted SGR on color TTY without artifacts', async () => {
  assert.equal(safeStyled('\x1b[1mHi\x1b[22m'), '\x1b[1mHi\x1b[22m')
  assert.equal(safeStyled('\x1b[2Jclear\x1b]8;;https://evil\x07link\x1b]8;;\x07\x1b'), 'clearlink')
  assert.equal(safe('\x1b[31mred\x1b[39m\x1b[2J\x1b]0;title\x07\x1b'), 'red')

  const origTTY = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY')
  await withEnv({ TERM: 'xterm-256color', NO_COLOR: undefined }, async () => {
    try {
      Object.defineProperty(process.stdout, 'isTTY', { configurable: true, value: true })

      const h = safeStyled(heading('Hi', 'sub'))
      assert.equal(h.includes('\x1b[1mHi\x1b[22m'), true)
      assert.doesNotMatch(h, /(?:^|[^\x1b])\[1m/)

      const grid = safeStyled(table(['STATUS', 'MODEL'], [[badge('ready', 'good'), '\x1b[31mEVIL\x1b[39m']]))
      assert.equal(grid.includes('\x1b[32mready\x1b[39m'), true)
      assert.equal(grid.includes('\x1b[31m'), false)
      assert.equal(grid.includes('EVIL'), true)

      const kv = safeStyled(fields({ State: badge('ok', 'good'), Host: '\x1b[31mBAD\x1b[39m' }))
      assert.equal(kv.includes('\x1b[32mok\x1b[39m'), true)
      assert.equal(kv.includes('\x1b[31m'), false)

      // doctor.data.next must never contain ANSI escapes even on a color TTY.
      const doc = await doctor(new IO(), { 'tools-only': true }, () => ['synthetic'])
      assert.equal(doc.data.next.includes('\x1b'), false)
      assert.doesNotMatch(doc.data.next, /\[1m/)

      // With NO_COLOR set, neither escapes nor artifacts appear.
      process.env.NO_COLOR = '1'
      const plain = safeStyled(heading('Hi'))
      assert.equal(plain, 'Hi')
    } finally {
      if (origTTY) Object.defineProperty(process.stdout, 'isTTY', origTTY)
      else delete process.stdout.isTTY
    }
  })

  // Untrusted choice labels and hints are sanitized before reaching Clack.
  await withTTY(async ({ io, send, screen }) => {
    send('\r')
    await io.choose('Pick', [{ value: 'a', label: '\x1b]8;;https://evil\x07safe-label', hint: '\x1b[2Jclean-hint' }])
    assert.equal(screen().includes('https://evil'), false)
    assert.equal(screen().includes('\x1b[2J'), false)
  })
})

test('all help screens wrap within 80 columns and devices use plain English headings', async () => {
  const names = ['', ...new Set(commands.map(c => c.name.split(' ')[0])), ...commands.map(c => c.name)]
  for (const name of names) {
    const text = stripVTControlCharacters(help(name).text)
    for (const line of text.split('\n')) {
      if (line.trimStart().startsWith('homelab backup restore 302 ')) continue
      assert.ok(line.length <= 80, `${name || 'root'} line exceeds 80 cols (${line.length}): ${line}`)
    }
  }

  const ca = '-----BEGIN CERTIFICATE-----\nfixture'
  const GiB = 1024 ** 3
  const io = new IO()
  io.json = io.nonInteractive = true
  await withEnv({
    HOMELAB_DOMAIN: 'example.test', HOMELAB_REPO: 'owner/lab', HOMELAB_OPERATIONS_TOKEN: 'op-token-value',
    HOMELAB_PVE_READERS: JSON.stringify({ 'first:g1': 'reader-token-value-12345678901234567890' }),
  }, async () => {
    io.request = async (host, path) => {
      if (host === 'enroll.example.test')
        return { domain: 'example.test', hosts: [{ name: 'first', generation: 1, state: 'verified', address: '100.64.0.2', ca }] }
      if (path.endsWith('disks/list')) return { data: [{ devpath: '/dev/nvme0n1', model: 'WD', size: 100 * GiB }] }
      if (path.endsWith('/network')) return { data: [{ iface: 'vmbr0', type: 'bridge', active: 1 }] }
      if (path.includes('hardware/pci')) return { data: [{ id: '0000:01:00.0', device_name: 'NIC', iommugroup: 3 }] }
      return { data: [] }
    }
    const res = await devices(await Lab.open(io), 'first')
    assert.match(res.text, /Disks/)
    assert.match(res.text, /Network interfaces/)
    assert.match(res.text, /PCI devices/)
    assert.match(res.text, /USB devices/)
    assert.doesNotMatch(res.text, /\bdevpath\b|\biommugroup\b/)
  })
})

test('dry-run and prepare follow-up commands preserve exact groups, flags and --repo without auto-approving', async t => {
  const p = new Providers(t)
  const initPreview = await p.execute('init', { staging: true, domain, 'dry-run': true })
  assert.match(p.output[0], /Homelab setup preview/)
  assert.doesNotMatch(p.output[0], /credentials status/i)
  assert.match(initPreview.text, /homelab init --staging --domain example\.test/)
  assert.doesNotMatch(initPreview.text, /--yes|--allow-/)
  assert.doesNotMatch(initPreview.text, /no hosts active/i)
  const readPrompts = p.output.filter(line => /^Check (your GitHub|1Password for)/.test(line))
  assert.equal(readPrompts.length, 2)
  assert.doesNotMatch(readPrompts[0], /Step 1 of 2|Step 2 of 2/)
  assert.doesNotMatch(readPrompts[1], /Step 1 of 2|Step 2 of 2/)
  assert.match(readPrompts[0], /GitHub.*repository.*secret names/)
  assert.doesNotMatch(readPrompts[0], /owner\/homelab/)
  assert.match(readPrompts[1], /example\.test vault exists.*managed homelab credentials/)
  assert.match(readPrompts[1], /recovery vault.*only the public half of its LAN recovery key/)
  assert.match(readPrompts[1], /ask you to unlock/)
  assert.doesNotMatch(initPreview.text, /Pin repository domain|Connect Tailscale trust/)

  const completed = await p.execute('init', { staging: true })
  assert.doesNotMatch(completed.text, /no hosts are enrolled yet/i)
  assert.match(completed.text, /Deployments stay off until you approve homelab activate/)
  assert.match(completed.text, /homelab host add NAME[\s\S]*homelab preflight/)
  assert.equal(p.output.filter(line => line.includes('Revoke your temporary Tailscale API key')).length, 0)
  assert.match(completed.text, /Revoke your temporary Tailscale API key/)

  const rotCloudflare = await p.rotate(['cloudflare'], { 'dry-run': true })
  assert.match(rotCloudflare.text, /homelab credentials rotate cloudflare\b/)
  assert.doesNotMatch(rotCloudflare.text, /Run homelab credentials rotate when ready/)

  const rotAll = await p.rotate([], { all: true, staging: true, 'dry-run': true })
  assert.match(rotAll.text, /homelab credentials rotate --all --staging\b/)

  p.failCheck = true
  await assert.rejects(p.rotate(['cloudflare']), /did not pass/)
  const st = await p.execute('credentials status')
  const resumeArgs = parse(st.data.resume.split(' ').slice(1)).args
  assert.equal(resumeArgs.repo, p.repo)
  const resumeId = resumeArgs.resume
  const rotResume = await p.rotate([], { resume: resumeId, 'dry-run': true })
  assert.match(rotResume.text, new RegExp(`homelab credentials rotate --resume ${resumeId}\\b`))
  p.failCheck = false
  await p.rotate([], { resume: resumeId })

  // Preserve --repo in power --dry-run, backup restore --prepare/--dry-run, and enrollment --dry-run.
  const ca = '-----BEGIN CERTIFICATE-----\nfixture'
  const GiB = 1024 ** 3
  const io = new IO()
  io.json = io.nonInteractive = true
  await withEnv({
    HOMELAB_DOMAIN: 'example.test', HOMELAB_OPERATIONS_TOKEN: 'op-token-value',
    HOMELAB_PVE_READERS: JSON.stringify({ 'first:g1': 'reader-token-value-12345678901234567890' }),
  }, async () => {
    io.request = async (host, path) => {
      if (host === 'enroll.example.test') {
        if (path === '/inventory') return { domain: 'example.test', hosts: [{ name: 'first', generation: 1, state: 'verified', address: '100.64.0.2', ca }] }
        if (path === '/history') return [{ kind: 'backup', at: Date.now(), source: 'first', generation: 1, result: 'success', snapshot: 'vm/202/2026-12-23T02:32:41Z' }]
        if (path === '/request-restore') return { id: 'b'.repeat(32) }
      }
      if (path.endsWith('/qemu')) return { data: [{ vmid: 202, name: 'delphi', status: 'running', cpus: 2, maxmem: 2 * GiB, uptime: 100 }] }
      if (path.endsWith('/lxc')) return { data: [] }
      if (path.endsWith('/pending')) return { data: [] }
      if (path.endsWith('/config')) return { data: { onboot: 1 } }
      if (path.endsWith('/tasks?source=active')) return { data: [] }
      return { data: {} }
    }
    const lab = await Lab.open(io, 'owner/custom-fork')
    const pDry = await power(lab, 'vm', 'stop', 'delphi', { 'dry-run': true, repo: 'owner/custom-fork', host: 'first' })
    assert.match(pDry.text, /homelab vm stop delphi --repo owner\/custom-fork --host first --confirm /)

    const rDry = await restore(lab, '202', {
      'dry-run': true, repo: 'owner/custom-fork', source: 'first',
      snapshot: 'vm/202/2026-12-23T02:32:41Z', to: 'first', id: '402', storage: 'local-lvm',
    })
    assert.match(rDry.text, /powered off with network disconnected/)
    assert.match(rDry.text, /--repo owner\/custom-fork/)

    io.yes = true
    const rPrep = await restore(lab, '202', {
      prepare: true, repo: 'owner/custom-fork', source: 'first',
      snapshot: 'vm/202/2026-12-23T02:32:41Z', to: 'first', id: '402', storage: 'local-lvm',
    })
    assert.match(rPrep.text, /homelab backup approve b{32} --repo owner\/custom-fork/)
  })
})

test('spinners stop cleanly on thrown errors without leaking timers, and notices are bundled', async () => {
  const noticesPath = new URL('../dist/vendor/THIRD_PARTY_NOTICES.txt', import.meta.url)
  assert.equal(existsSync(noticesPath), true)
  const notices = readFileSync(noticesPath, 'utf8')
  for (const pkg of ['@clack/prompts', 'picocolors', 'cli-table3']) assert.ok(notices.includes(pkg), pkg)

  // Enrollment throws inside enrollmentClient() on a TTY -> spinner must fail/stop cleanly.
  await withEnv({
    HOMELAB_DOMAIN: undefined, HOMELAB_OPERATIONS_TOKEN: undefined,
    OPERATIONS_TOKEN: undefined, HOMELAB_PVE_READERS: undefined, HOMELAB_PDM_READER: undefined,
  }, async () => {
    await withTTY(async ({ io }) => {
      let activeSpinners = 0
      const origSpin = io.spin.bind(io)
      io.spin = (msg, timer) => {
        activeSpinners++
        const h = origSpin(msg, timer)
        let closed = false
        const close = () => { if (!closed) { closed = true; activeSpinners-- } }
        return {
          update(m) { h.update(m) },
          done(m) { close(); h.done(m) },
          fail(m) { close(); h.fail(m) },
          clear() { close(); h.clear() },
        }
      }
      io.run = (tool, args) => {
        if (tool === 'gh' && args[7].endsWith('/LAB_DOMAIN')) return JSON.stringify({ value: 'example.test' })
        throw new Error('simulated vault failure')
      }
      await assert.rejects(enrollment(io, 'status', { repo: 'owner/lab', 'allow-providers': true, 'allow-vaults': true }))
      assert.equal(activeSpinners, 0)
    })
  })

  // Raw non-Stop error inside installRelease on a TTY -> spinner must still stop cleanly.
  await withTTY(async ({ io }) => {
    let activeSpinners = 0
    const origSpin = io.spin.bind(io)
    io.spin = (msg, timer) => {
      activeSpinners++
      const h = origSpin(msg, timer)
      let closed = false
      const close = () => { if (!closed) { closed = true; activeSpinners-- } }
      return {
        update(m) { h.update(m) },
        done(m) { close(); h.done(m) },
        fail(m) { close(); h.fail(m) },
        clear() { close(); h.clear() },
      }
    }
    const payload = Buffer.from('x')
    const rel = releaseInfo({
      tag_name: 'homelab-v9.9.9', draft: false, prerelease: false,
      assets: [{
        name: 'homelab.tgz', size: payload.length, state: 'uploaded',
        browser_download_url: 'https://github.com/Skarian/homelab/releases/download/homelab-v9.9.9/homelab.tgz',
        digest: 'sha256:2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881',
      }],
    }, '1.2.1')
    await assert.rejects(installRelease(io, rel, payload))
    assert.equal(activeSpinners, 0)
  })
})

test('health and alerts format known incidents in plain English, sanitize unknown IDs and preserve JSON IDs', async () => {
  assert.equal(describeIncident('deployment/failed'), 'Deployment failed')
  assert.equal(describeIncident('first/offline'), 'first offline')
  assert.equal(describeIncident('first/backup/verify'), 'first backup verification failed')
  assert.equal(describeIncident('first/management/certificate'), 'first management HTTPS certificate expires soon')
  assert.equal(describeIncident('\x1b[31mcustom/alert\x1b[39m'), 'custom/alert')

  const io = new IO()
  io.json = io.nonInteractive = true
  await withEnv({
    HOMELAB_DOMAIN: 'example.test', HOMELAB_REPO: 'owner/lab', HOMELAB_OPERATIONS_TOKEN: 'op-token-value',
  }, async () => {
    io.request = async (_host, path) => {
      if (path === '/inventory') return { domain: 'example.test', hosts: [{ name: 'first', generation: 1, state: 'verified', address: '100.64.0.2', ca: '-----BEGIN CERTIFICATE-----\nx' }] }
      return {
        enabled: true,
        active: ['first/backup/verify', 'first/offline', 'deployment/failed', '\x1b[31mweird/alert\x1b[39m'],
        history: [{ at: Date.now(), id: 'first/backup/verify', open: true }],
        jobs: {}, backups: {}, reports: { first: { at: Date.now(), generation: 1, storage: 20, security: 0 } },
      }
    }
    const lab = await Lab.open(io)
    const status = await health(lab, 'status', false)
    assert.match(status.text, /Alert emails on/)
    assert.match(status.text, /first backup verification failed/)
    assert.match(status.text, /first offline/)
    assert.match(status.text, /Deployment failed/)
    assert.match(status.text, /weird\/alert/)
    assert.equal(status.text.includes('\x1b[31m'), false)
    assert.deepEqual(status.data.active, ['first/backup/verify', 'first/offline', 'deployment/failed', '\x1b[31mweird/alert\x1b[39m'])

    const alertView = await alerts(lab, 'list')
    assert.match(alertView.text, /Alert emails/)
    assert.match(alertView.text, /first backup verification failed/)
    assert.equal(alertView.data.history[0].id, 'first/backup/verify')
  })
})

test('usb preview and approval retry safely quote metacharacter paths and fall back on apostrophes', async () => {
  const io = new IO()
  io.json = true
  io.request = async () => [{
    tag_name: 'homelab-usb-' + 'a'.repeat(40), target_commitish: 'a'.repeat(40), draft: false, prerelease: false,
    assets: [{ name: 'homelab-installer.iso', size: 1024, state: 'uploaded',
      browser_download_url: 'https://github.com/Skarian/homelab/releases/download/homelab-usb-' + 'a'.repeat(40) + '/homelab-installer.iso',
      digest: 'sha256:' + 'b'.repeat(64) }],
  }]

  const def = await usb(io, 'download', undefined, true)
  assert.match(def.text, /Run homelab usb download to download/)

  const meta = await usb(io, 'download', 'lab & $1.iso', true)
  assert.match(meta.text, /Run homelab usb download 'lab & \$1\.iso' to download/)
  await assert.rejects(usb(io, 'download', 'lab & $1.iso', false), err => {
    assert.equal(err.exit, 3)
    assert.equal(err.guidance.retry, "homelab usb download 'lab & $1.iso' --dry-run --json")
    return true
  })

  const quote = await usb(io, 'download', "neil's.iso", true)
  assert.match(quote.text, /with the same file path/)
  assert.equal(quote.text.includes("neil's.iso'"), false)
  await assert.rejects(usb(io, 'download', "neil's.iso", false), err => {
    assert.equal(err.exit, 3)
    assert.equal(err.guidance.retry, 'homelab usb download --dry-run --json')
    assert.match(err.guidance.resolution, /same file path/)
    return true
  })
})

test('UX tests preserve the native process.env object and leak no fixture variables', () => {
  // Compare booleans so a failure cannot dump the environment or a token.
  assert.ok(process.env === nativeEnv, 'A test replaced the native process.env object')
  for (const [key, value] of Object.entries(initialFixtures))
    assert.ok(process.env[key] === value, 'A test changed ' + key)
  if (process.platform === 'win32')
    assert.ok(process.env.PATH === process.env.Path, 'Windows PATH lookup became case-sensitive')
})
