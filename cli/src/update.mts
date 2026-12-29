import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Diagnostics, providerMessage } from './diagnostics.mts'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { versions } from './commands.mts'
import { check, childEnv, decode, IO, sha256, Stop, type Data } from './io.mts'
import { bytes, type Result } from './output.mts'

// A lab fork controls its own infrastructure. It is never the update channel
// of a CLI installed from the upstream project.
export const source = 'Skarian/homelab'
const origin = 'https://github.com/' + source
const asset = 'homelab.tgz'
const root = fileURLToPath(new URL('..', import.meta.url))
const parts = versions.name.split('/')
const installed = (prefix: string) => join(prefix, process.platform === 'win32' ? '' : 'lib', 'node_modules', ...parts)
const maximum = 5 * 1024 * 1024

function semver(version: string) {
  check(/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version) &&
    version.split('.').every(v => Number.isSafeInteger(Number(v))), 'Expected a stable CLI version.')
  return version.split('.').map(Number)
}

export function releaseInfo(result: Data, current: string) {
  const tag = result.tag_name
  check(!result.draft && !result.prerelease && typeof tag === 'string' && tag.startsWith('homelab-v'),
    'No stable homelab CLI release found.')
  const latest = tag.slice('homelab-v'.length)
  const next = semver(latest), prior = semver(current)
  const difference = next.findIndex((v, i) => v !== prior[i])
  const available = difference >= 0 && next[difference] > prior[difference]
  const matches = result.assets.filter((row: Data) => row.name === asset)
  const url = `${origin}/releases/download/${tag}/${asset}`
  check(matches.length === 1 && matches[0].browser_download_url === url && matches[0].state === 'uploaded' &&
    Number.isSafeInteger(matches[0].size) && matches[0].size > 0 && matches[0].size <= maximum &&
    /^sha256:[a-f0-9]{64}$/.test(matches[0].digest), 'Missing or invalid release asset or SHA-256 digest.')
  return { current, latest, available, url, size: matches[0].size as number, digest: matches[0].digest as string }
}

type Release = ReturnType<typeof releaseInfo>

export async function* releaseBytes(release: { url: string, size: number }, timeout: number, trace = new Diagnostics()) {
  const error = 'The GitHub release download failed. Check connectivity and retry.'
  const started = Date.now()
  const signal = AbortSignal.timeout(timeout)
  let url = release.url
  for (let count = 0; count < 4; count++) {
    const response = await fetch(url, { signal, redirect: 'manual', credentials: 'omit' })
    const requestId = response.headers.get('x-github-request-id') || response.headers.get('x-ms-request-id') || ''
    trace.event('download', { host: new URL(url).hostname, status: response.status, requestId, ms: Date.now() - started })
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel()
      const dest = new URL(response.headers.get('location') ?? '', url)
      check(['https://release-assets.githubusercontent.com', 'https://objects.githubusercontent.com'].includes(dest.origin) &&
        !dest.username && !dest.password, 'Refusing an unexpected release redirect.')
      url = dest.href
      continue
    }
    if (response.status !== 200 || !response.body) {
      const chunks: Buffer[] = []
      let n = 0
      if (response.body) for await (const chunk of response.body) {
        if ((n += chunk.length) > 16 * 1024 * 1024) break
        chunks.push(Buffer.from(chunk))
      }
      const message = providerMessage(Buffer.concat(chunks).toString('utf8'), trace)
      throw new Stop(trace.clean([error, 'HTTP ' + response.status + ' ' + response.statusText,
        requestId && 'Request ID  ' + requestId, message, n > 16 * 1024 * 1024 && 'Error body exceeded 16 MiB.'].filter(Boolean).join('\n')))
    }
    let size = 0
    for await (const chunk of response.body) {
      size += chunk.length
      check(size <= release.size, error + ' Expected ' + release.size + ' bytes, received at least ' + size + '.')
      yield chunk
    }
    check(size === release.size, error + ' Expected ' + release.size + ' bytes, received ' + size + '.')
    return
  }
  throw new Stop(error + ' Exceeded the release redirect limit.')
}

export async function download(release: Release, trace?: Diagnostics): Promise<Buffer> {
  const chunks = []
  for await (const chunk of releaseBytes(release, 90_000, trace)) chunks.push(chunk)
  return Buffer.concat(chunks)
}

async function probe(io: IO, prefix: string, version: string, cwd: string) {
  const path = installed(prefix)
  const manifest = decode(readFileSync(join(path, 'package.json'), 'utf8'))
  const message = 'The installed CLI failed its version check.'
  check(manifest.name === versions.name && manifest.version === version && manifest.bin.homelab === 'dist/main.mjs' &&
    !Object.keys(manifest.dependencies ?? {}).length, message)
  let result
  try {
    result = await promisify(execFile)(process.execPath, [join(path, 'dist/main.mjs'), 'version', '--json'], {
      cwd, timeout: 20_000, windowsHide: true, env: childEnv('node'), encoding: 'utf8',
    })
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { stderr?: string }
    throw new Stop(message + '\n' + io.diagnostics.clean([err.code, err.stderr || io.diagnostics.describe(error)].join(' ')))
  }
  check(decode(result.stdout, message).data?.version === version, message)
}

export async function installRelease(io: IO, release: Release, bytesData: Buffer) {
  check(bytesData.length === release.size && 'sha256:' + sha256(bytesData) === release.digest,
    'Release digest mismatch. Your current installation was not changed.')
  const prefix = resolve(root, process.platform === 'win32' ? '../../..' : '../../../..')
  check(existsSync(installed(prefix)) && realpathSync(installed(prefix)) === realpathSync(root) &&
    resolve(root) === installed(prefix), 'Updates require a global installation. Install the GitHub bundle with npm install -g first.')

  const dir = mkdtempSync(join(tmpdir(), 'homelab-update-'))
  const next = join(dir, 'candidate.tgz')
  const lock = join(prefix, '.homelab-update.lock')
  const stage = join(dir, 'stage')
  let locked = false, retain = false
  const npm = (args: string[]) => io.run('npm', [...args, '--offline', '--ignore-scripts', '--no-audit', '--no-fund'],
    { cwd: dir, reason: 'npm could not install the CLI. Check your global prefix and folder permissions.' })
  const install = (file: string, to: string) => npm(['install', '--global', '--prefix', to, file])
  const spin = io.spin(`Testing homelab ${release.latest} in a temporary folder...`)
  try {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
      locked = true
    } catch (error) {
      io.diagnostics.capture('Lock the global CLI folder', error)
      throw new Stop('Another update is running or the global folder is not writable. Check permissions and .homelab-update.lock.')
    }
    writeFileSync(next, bytesData, { flag: 'wx', mode: 0o600 })
    await install(next, stage)
    await probe(io, stage, release.latest, dir)
    // Pack the exact working copy before replacing it. Keep npm in charge
    // of its platform-specific shims and permissions, including on Windows.
    spin.update(`Backing up homelab ${release.current} and installing ${release.latest}...`)
    await probe(io, prefix, release.current, dir)
    const prior = decode(await npm(['pack', root, '--json']))[0]
    check(prior.version === release.current && prior.name === versions.name && /^[\w.-]+\.tgz$/.test(prior.filename),
      'Could not back up the current CLI version for rollback.')
    const backup = join(dir, prior.filename)
    try {
      await install(next, prefix)
      await probe(io, prefix, release.latest, dir)
      spin.done(`Installed homelab ${release.latest}`)
    } catch (error) {
      io.diagnostics.capture('Install the new CLI', error)
      spin.update(`Update failed. Restoring homelab ${release.current}...`)
      try {
        await install(backup, prefix)
        await probe(io, prefix, release.current, dir)
        spin.fail(`Update failed. Restored homelab ${release.current}`)
      } catch (rollback) {
        io.diagnostics.capture('Restore the previous CLI', rollback)
        retain = true
        spin.fail('Update and rollback failed')
        throw new Stop('Update and automatic rollback failed. Reinstall the saved package with npm install -g ' + backup, 'rollback_failed')
      }
      throw new Stop('Update failed. Restored homelab ' + release.current + '.', 'rolled_back')
    }
  } catch (err) {
    if (!(err instanceof Stop && (err.code === 'rolled_back' || err.code === 'rollback_failed'))) spin.fail('Update stopped')
    throw err
  } finally {
    try { if (locked) rmSync(lock, { force: true }) }
    catch (error) { io.diagnostics.capture('Release the CLI update lock', error) }
    try { if (!retain) rmSync(dir, { recursive: true, force: true }) }
    catch (error) { io.diagnostics.capture('Remove temporary update files', error) }
  }
}

export async function update(io: IO, checkOnly: boolean): Promise<Result> {
  const checkSpin = io.spin('Checking GitHub for a newer homelab CLI...')
  let response: Data
  try {
    response = await io.request('api.github.com', '/repos/' + source + '/releases/latest', {
      reason: 'Could not read the latest public CLI release. Check connectivity and GitHub API limits.',
    })
    checkSpin.clear()
  } catch (err) {
    checkSpin.fail('Could not check for updates')
    throw err
  }
  const release = releaseInfo(response, versions.version)
  const { current, latest, available } = release
  if (checkOnly || !available) return {
    data: { current, latest, available, updated: false },
    text: available
      ? `homelab ${latest} is available (installed ${current}). Run homelab update to install it.`
      : `homelab ${current} is up to date.`,
  }
  const dlSpin = io.spin(`Downloading homelab ${latest} (${bytes(release.size)})...`)
  let payload: Buffer
  try {
    payload = await download(release, io.diagnostics)
    dlSpin.done(`Downloaded homelab ${latest}`)
  } catch (error) {
    io.diagnostics.capture('Download the CLI', error)
    dlSpin.fail('Download failed')
    throw new Stop('Could not download the GitHub release safely. Your current installation was not changed.')
  }
  await installRelease(io, release, payload)
  return {
    data: { current: latest, previous: current, latest, available: false, updated: true },
    text: `Updated homelab from ${current} to ${latest}.`,
  }
}
