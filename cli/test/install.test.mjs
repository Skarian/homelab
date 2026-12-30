import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { join, delimiter } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { childEnv, IO, sha256 } from '../dist/io.mjs'
import { versions } from '../dist/commands.mjs'
import { releaseInfo, download } from '../dist/update.mjs'

const win = process.platform === 'win32'
const repo = 'https://github.com/Skarian/homelab'
const asset = (version, bytes) => ({
  tag_name: 'homelab-v' + version, prerelease: false, draft: false,
  assets: [{ name: 'homelab.tgz', digest: 'sha256:' + sha256(bytes), state: 'uploaded', size: bytes.length,
    browser_download_url: repo + '/releases/download/homelab-v' + version + '/homelab.tgz' }],
})

test('update checks stable tags numerically and refuses an ambiguous or foreign release', () => {
  const release = asset('1.10.0', Buffer.from('data'))
  assert.equal(releaseInfo(release, '1.9.0').available, true)
  assert.equal(releaseInfo(release, '1.10.0').available, false)
  assert.equal(releaseInfo(release, '2.0.0').available, false)
  for (const change of [{ tag_name: 'v1.10.0' }, { draft: true }, { prerelease: true }, { assets: [] },
    { assets: [...release.assets, ...release.assets] }, { assets: [{ ...release.assets[0], digest: '' }] },
    { assets: [{ ...release.assets[0], browser_download_url: 'https://foreign.invalid/file' }] }])
    assert.throws(() => releaseInfo({ ...release, ...change }, '1.0.0'))
})

test('update download rejects other hosts and oversized release responses', async t => {
  const info = releaseInfo(asset('2.0.0', Buffer.from('data')), '1.0.0')
  const get = t.mock.method(globalThis, 'fetch', async () => Response.redirect('https://foreign.invalid/'))
  await assert.rejects(download(info), /redirect/)
  assert.equal(get.mock.callCount(), 1)
  get.mock.mockImplementation(async () => new Response('too much'))
  await assert.rejects(download(info), /download failed/)
})

test('install, update --check, bad digest, rollback and upgrade through the actual global command', { timeout: 180000 }, async t => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), 'homelab install ')))
  t.after(() => rmSync(tmp, { force: true, recursive: true, maxRetries: 4 }))
  // The update check starts the new CLI without HOMELAB_ settings. Keep its
  // log out of the real folder.
  const real = { ...process.env }
  Object.assign(process.env, { LOCALAPPDATA: tmp, XDG_STATE_HOME: tmp })
  t.after(() => { for (const key of ['LOCALAPPDATA', 'XDG_STATE_HOME']) if (real[key] === undefined) delete process.env[key]; else process.env[key] = real[key] })
  const io = new IO()
  io.cwd = tmp
  io.json = true
  const root = fileURLToPath(new URL('..', import.meta.url))
  const packageDir = join(tmp, 'source'), prefix = join(tmp, 'prefix')
  const installed = join(prefix, win ? '' : 'lib', 'node_modules', ...versions.name.split('/'))
  const bin = win ? prefix : join(prefix, 'bin')
  const cache = join(tmp, 'cache')
  const run = io.run.bind(io)
  io.run = (name, args, options = {}) => run(name, args, { ...options, env: { npm_config_cache: cache } })
  function npm(...args) { return io.run('npm', [...args, '--offline', '--ignore-scripts', '--no-fund', '--no-audit']) }
  function invoke(...args) {
    const result = spawnSync(win ? 'powershell.exe' : 'homelab', win ?
      ['-NoProfile', '-NonInteractive', '-Command', '& homelab.cmd ' + args.join(' ') + ' --json; exit $LASTEXITCODE'] :
      [...args, '--json'], { cwd: tmp, env: { ...childEnv('node'), HOME: tmp, USERPROFILE: tmp, HOMELAB_LOG_DIR: join(tmp, 'logs'),
        PATH: bin + delimiter + process.env.PATH }, encoding: 'utf8' })
    assert.equal(result.stderr, '')
    const response = JSON.parse(result.stdout)
    assert.equal(response.ok, result.status === 0)
    return { status: result.status, ...response }
  }
  function cli(...args) {
    const response = invoke(...args)
    assert.equal(response.status, 0)
    return response.data
  }
  // Pack the actual build. Test a second release in an isolated copy.
  async function pack(path) {
    const [file] = JSON.parse(await npm('pack', path, '--json'))
    assert.ok(file.files.every(({ path }) => path.startsWith('dist/') || ['package.json', 'README.md'].includes(path)))
    return join(tmp, file.filename)
  }
  await npm('install', '--global', '--prefix', prefix, await pack(root))
  assert.equal(cli('version').version, versions.version)
  const bundled = await import(pathToFileURL(join(installed, 'dist/setup/create.mjs')))
  const starter = bundled.starter()
  assert.equal(starter.files['hosts.json'], '{}\n')
  assert.equal(cli('connect', '--help').name, 'connect')
  assert.equal(invoke('doctor').data.repo, undefined)
  assert.equal(invoke('doctor', '--repo', 'owner/second').data.repo, 'owner/second')
  assert.ok(cli('health', '--help').commands.some(c => c.name === 'health'))
  assert.equal(cli('backup', 'restore', '302', '--help').name, 'backup restore')
  // Check the installed command from a fresh checkout, never an owner's lab.
  // No account access is authorized here, even if all tools are installed.
  await run('git', ['init', '--quiet', '--template=', '--initial-branch=main'])
  await run('git', ['remote', 'add', 'origin', 'https://github.com/example/lab.git'])
  mkdirSync(join(tmp, 'config'))
  writeFileSync(join(tmp, 'config/domain'), 'lab.example\n')
  const local = invoke('doctor')
  assert.equal(local.data.repo, 'example/lab')
  assert.equal(local.data.domain, 'lab.example')
  assert.deepEqual(local.data.providers, [])
  assert.ok([0, 4].includes(local.status))
  const preview = invoke('init', '--dry-run')
  if (local.ok) {
    assert.equal(preview.status, 3)
    assert.equal(preview.error.code, 'input_required')
    assert.match(preview.error.retry, /--allow-providers --json$/)
    assert.equal(invoke('doctor', '--providers').status, 3)
  } else {
    // A read-only preview can still run when just a write flag is absent.
    assert.ok(['prerequisite', 'input_required'].includes(preview.error.code))
  }
  assert.equal(invoke('init').status, 3)
  assert.equal(readFileSync(join(tmp, 'config/domain'), 'utf8'), 'lab.example\n')
  mkdirSync(join(tmp, 'terraform'))
  writeFileSync(join(tmp, 'terraform/placement.tf'), starter.files['terraform/placement.tf'])
  writeFileSync(join(tmp, 'config/domain'), 'lab.invalid\n')
  const checkout = invoke('doctor')
  assert.equal(checkout.data.repo, 'example/lab')
  assert.equal(checkout.data.domain, undefined)
  const profile = join(tmp, '.config/homelab/repository.json')
  const binding = JSON.stringify({ repo: 'owner/saved', id: 51 })
  mkdirSync(join(tmp, '.config/homelab'), { recursive: true })
  writeFileSync(profile, binding)
  assert.equal(invoke('doctor').data.repo, 'owner/saved')
  mkdirSync(packageDir)
  cpSync(join(root, 'dist'), join(packageDir, 'dist'), { recursive: true })
  const next = (Number(versions.version.split('.')[0]) + 1) + '.0.0'
  writeFileSync(join(packageDir, 'package.json'), JSON.stringify({ ...versions, version: next }))
  const bytes = readFileSync(await pack(packageDir))
  const module = await import(pathToFileURL(join(installed, 'dist/update.mjs')))
  const release = asset(next, bytes)
  io.request = async (host, path) => {
    assert.equal(host, 'api.github.com')
    assert.equal(path, '/repos/Skarian/homelab/releases/latest')
    return release
  }
  let buffer = Buffer.alloc(bytes.length)
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(buffer))
  assert.equal((await module.update(io, true)).data.available, true)
  assert.equal(fetch.mock.callCount(), 0)
  await assert.rejects(module.update(io, false), /digest mismatch/)
  assert.equal(cli('version').version, versions.version)
  buffer = bytes
  const install = io.run
  let failed = false
  io.run = async (tool, args, opts) => {
    const result = await install(tool, args, opts)
    if (args.includes(prefix) && !failed) {
      failed = true
      throw new Error('simulated loss of the install result')
    }
    return result
  }
  await assert.rejects(module.update(io, false), { code: 'rolled_back' })
  assert.ok(failed)
  assert.equal(cli('version').version, versions.version)
  assert.equal((await module.update(io, false)).data.current, next)
  assert.equal(cli('version').version, next)
  assert.equal(readFileSync(profile, 'utf8'), binding)
  assert.equal(readFileSync(join(tmp, 'config/domain'), 'utf8'), 'lab.invalid\n')
  assert.equal(existsSync(join(prefix, '.homelab-update.lock')), false)
})
