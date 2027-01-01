import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { isDeepStrictEqual } from 'node:util'
import { parse } from '../dist/commands.mjs'
import { enrollment } from '../dist/enrollment.mjs'
import { childEnv, IO, sha256, Stop } from '../dist/io.mjs'
import { usb } from '../dist/usb.mjs'

const iso = 'homelab-installer.iso', bytes = Buffer.from('image')
const commit = 'a'.repeat(40), tag = 'homelab-usb-' + commit
const url = 'https://github.com/Skarian/homelab/releases/download/' + tag + '/' + iso
const asset = { name: iso, size: bytes.length, state: 'uploaded', browser_download_url: url, digest: 'sha256:' + sha256(bytes) }
const release = { tag_name: tag, target_commitish: commit, draft: false, prerelease: false, assets: [asset] }

function media(t) {
  const io = new IO()
  io.json = true
  io.cwd = realpathSync(mkdtempSync(join(tmpdir(), 'homelab media ')))
  t.after(() => rmSync(io.cwd, { recursive: true, force: true, maxRetries: 4 }))
  io.run = () => assert.fail('No local tools or accounts required')
  io.request = async (host, path, options) => {
    assert.equal(host, 'api.github.com')
    assert.equal(path, '/repos/Skarian/homelab/releases?per_page=100&page=1')
    assert.deepEqual(Object.keys(options), ['reason'])
    return [{ tag_name: 'homelab-v9.0.0' }, { ...release, draft: true }, release]
  }
  return io
}

test('USB preview and consent, streamed download, repeat and verification from a path with spaces', async t => {
  const io = media(t), file = 'my usb.iso'
  assert.deepEqual(parse(['usb', 'download', file]).parts, [file])
  assert.throws(() => parse(['usb', 'verify', file, 'another.iso']))
  const get = t.mock.method(globalThis, 'fetch', async (address, opts) => {
    assert.equal(opts.credentials, 'omit')
    assert.equal(opts.redirect, 'manual')
    if (address === url) return Response.redirect('https://release-assets.githubusercontent.com/media')
    assert.equal(address, 'https://release-assets.githubusercontent.com/media')
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.subarray(0, 2))
      controller.enqueue(bytes.subarray(2))
      controller.close()
    } }))
  })
  assert.equal((await usb(io, 'download', file, true)).data.wouldDownload, true)
  await assert.rejects(usb(io, 'download', file), { code: 'input_required' })
  await assert.rejects(usb(io, 'verify', file), /not found/)
  assert.equal(get.mock.callCount(), 0)
  assert.deepEqual(readdirSync(io.cwd), [])
  io.yes = true
  assert.equal((await usb(io, 'download', file)).data.downloaded, true)
  assert.deepEqual(readFileSync(join(io.cwd, file)), bytes)
  assert.deepEqual(readdirSync(io.cwd), [file])
  assert.equal((await usb(io, 'download', file)).data.downloaded, false)
  assert.equal((await usb(io, 'verify', file)).data.verified, true)
  writeFileSync(join(io.cwd, file), 'wrong')
  await assert.rejects(usb(io, 'download', file), /mismatch/)
  assert.equal(readFileSync(join(io.cwd, file), 'utf8'), 'wrong')
  assert.equal(get.mock.callCount(), 2)
})

test('USB validation refuses other origins, oversized or ambiguous releases and invalid destinations', async t => {
  const io = media(t)
  io.yes = true
  const get = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected download'))
  await assert.rejects(usb(io, 'download', '/dev/sda'), { code: 'usage' })
  await assert.rejects(usb(io, 'download', '.'), { code: 'usage' })
  if (process.platform === 'win32')
    for (const file of ['nul.iso', 'file:stream.iso', '\\\\.\\drive.iso'])
      await assert.rejects(usb(io, 'download', file), { code: 'usage' })
  for (const change of [{ target_commitish: 'main' }, { assets: [asset, asset] }, { assets: [] },
    { assets: [{ ...asset, size: 2 ** 31 }] }, { assets: [{ ...asset, digest: null }] },
    { assets: [{ ...asset, browser_download_url: 'https://foreign.invalid/test.iso' }] }]) {
    io.request = async () => [{ ...release, ...change }]
    await assert.rejects(usb(io, 'download'), /Invalid USB/)
  }
  io.request = async () => [{ ...release, prerelease: true }, { ...release, draft: true }]
  await assert.rejects(usb(io, 'download'), { code: 'not_released' })
  assert.equal(get.mock.callCount(), 0)
})

test('USB failures remove the partial file and never clobber another download', async t => {
  const io = media(t)
  io.yes = true
  const get = t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://other.test/media'))
  await assert.rejects(usb(io, 'download'), /redirect/)
  let first = true
  const interrupted = new ReadableStream({ pull(controller) {
    if (first) { first = false; controller.enqueue(bytes.subarray(0, 1)) }
    else controller.error(new Error('private detail'))
  } })
  for (const body of ['bad', 'too long', 'wrong', interrupted]) {
    get.mock.mockImplementation(async () => new Response(body))
    await assert.rejects(usb(io, 'download'), /mismatch|download failed|Could not read or save/)
    assert.deepEqual(readdirSync(io.cwd), [])
  }
  get.mock.mockImplementation(async () => {
    writeFileSync(join(io.cwd, iso), 'preserve')
    return new Response(bytes)
  })
  await assert.rejects(usb(io, 'download'), /Could not read or save/)
  assert.deepEqual(readdirSync(io.cwd), [iso])
  assert.equal(readFileSync(join(io.cwd, iso), 'utf8'), 'preserve')
})

const repo = 'owner/lab', domain = 'example.test', vault = 'v'.repeat(26), recovery = 'r'.repeat(26)
const secret = 'fixture-secret-do-not-log'
const approved = { repo, 'allow-providers': true, 'allow-vaults': true }
function owner(t) {
  const original = process.env
  process.env = childEnv('node')
  t.after(() => { process.env = original })
  const io = new IO()
  io.json = true
  io.receipt = { target: { repo, domain }, binding: { lab: vault, recovery } }
  io.gate = { domain, open: false, locked: false, hosts: [
    { name: 'first', generation: 2, recorded: 1, state: 'verified', extra: secret },
  ] }
  io.commands = []
  io.network = []
  io.run = (tool, args) => {
    io.commands.push([tool, ...args])
    if (tool === 'gh') {
      if (args[7].endsWith('/LAB_DOMAIN')) return JSON.stringify({ value: domain })
      const variables = [{ name: 'LAB_DOMAIN', value: domain }, { name: 'RECOVERY_VAULT_ID', value: recovery }]
      return JSON.stringify({ total_count: variables.length, variables })
    }
    assert.equal(tool, 'op')
    if (args[0] === 'item') {
      assert.deepEqual(args.slice(0, 5), ['item', 'get', 'homelab-setup', '--vault', domain])
      return JSON.stringify({ title: 'homelab-setup', vault: { id: vault },
        fields: [{ label: 'receipts', value: JSON.stringify(io.receipt) }] })
    }
    assert.deepEqual(args, ['read', 'op://' + vault + '/deploy-token/password'])
    return secret
  }
  io.request = async (host, path, opts) => {
    assert.equal(host, 'enroll.' + domain)
    assert.equal(opts.headers.Accept, 'application/json')
    io.network.push(path)
    if (path === '/status') {
      assert.equal(opts.bearer, undefined)
      assert.equal(opts.headers.Authorization, 'Basic ' + Buffer.from('lab:' + sha256(secret + ':status')).toString('base64'))
      return structuredClone(io.gate)
    }
    assert.ok(['/open', '/close'].includes(path))
    assert.equal(opts.method, 'POST')
    assert.equal(opts.bearer, secret)
    if (path === '/open') {
      if (io.redeploy) io.gate.hosts = io.redeploy
      if (!io.oldWorker && !isDeepStrictEqual(opts.data.approved, io.gate.hosts.map(({ name, generation, recorded, state }) => ({ name, generation, recorded, state }))))
        throw new Stop('refused\nHTTP 409 hosts changed since they were reviewed', 'provider')
    }
    io.gate.open = path === '/open'
    if (io.gate.open) io.gate.locked = false
    if (io.interrupt) throw Error(secret)
    return { open: io.gate.open }
  }
  return io
}

test('enrollment consent and private binding precede every deployment login read', async t => {
  const io = owner(t)
  io.yes = true
  await assert.rejects(enrollment(io, 'open', { repo }), { code: 'input_required' })
  assert.deepEqual(io.commands, [])
  await assert.rejects(enrollment(io, 'open', { repo, 'allow-providers': true }), { code: 'input_required' })
  assert.ok(io.commands.every(([tool]) => tool === 'gh'))
  io.receipt.target.repo = 'wrong/lab'
  await assert.rejects(enrollment(io, 'open', approved), /receipt/)
  assert.ok(io.commands.every(([, cmd]) => cmd !== 'read'))
  assert.deepEqual(io.network, [])
})

test('enrollment status shows a stalled install, and approval sends only the reviewed host fields', async t => {
  const io = owner(t)
  io.yes = true
  Object.assign(io.gate.hosts[0], { recorded: 2, state: 'joined', phase: 'confirm', last_seen: '2026-12-30T12:00:00.000Z',
    retry: { phase: 'connect', code: 143, count: 3 }, dispatch: 'refused' })
  const status = await enrollment(io, 'status', approved)
  assert.match(status.text, /first: step confirm, last contact 2026-12-30 12:00 UTC, failed 3 times at connect \(exit 143\), GitHub refused/)
  assert.deepEqual(status.data.hosts[0].retries, { step: 'connect', count: 3, exit: 143 })
  assert.doesNotMatch(JSON.stringify(status), /do-not-log/)
  assert.equal((await enrollment(io, 'open', approved)).data.open, true)
})

test('a host that changes during approval is never left open, including on an older Worker', async t => {
  for (const oldWorker of [false, true]) {
    const io = owner(t)
    Object.assign(io, { yes: true, oldWorker, redeploy: [{ name: 'second', generation: 1, recorded: null, state: 'pending' }] })
    await assert.rejects(enrollment(io, 'open', approved), error => {
      assert.equal(error.code, 'changed')
      assert.match(error.message, /not opened/)
      return true
    })
    assert.equal(io.gate.open, false)
  }
})

test('enrollment reports the trusted address and generations, then previews and rechecks only approved changes', async t => {
  const io = owner(t)
  const status = await enrollment(io, 'status', approved)
  assert.match(status.text, /https:\/\/enroll\.example\.test/)
  assert.equal(status.data.hosts[0].generation, 2)
  assert.equal(status.data.hosts[0].recorded, 1)
  assert.ok(!JSON.stringify(status).includes(secret))
  assert.equal((await enrollment(io, 'open', { ...approved, 'dry-run': true })).data.wouldChange, true)
  await assert.rejects(enrollment(io, 'open', approved), { code: 'input_required' })
  assert.deepEqual(io.network, ['/status', '/status', '/status'])
  io.yes = true
  io.network = []
  assert.equal((await enrollment(io, 'open', approved)).data.changed, true)
  assert.deepEqual(io.network, ['/status', '/open', '/status'])
  assert.equal((await enrollment(io, 'open', approved)).data.changed, false)
  io.gate.locked = true
  assert.equal((await enrollment(io, 'open', approved)).data.changed, true)
  assert.equal((await enrollment(io, 'close', approved)).data.open, false)
  assert.equal((await enrollment(io, 'close', approved)).data.changed, false)
  assert.equal(io.network.filter(v => v === '/close').length, 1)
  io.interrupt = true
  await assert.rejects(enrollment(io, 'open', approved), { code: 'unconfirmed' })
  assert.equal(io.network.at(-1), '/open')
  io.gate.domain = 'other.test'
  await assert.rejects(enrollment(io, 'close', approved), /Unexpected enrollment/)
  assert.equal(io.network.at(-1), '/status')
})
