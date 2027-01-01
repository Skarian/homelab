import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, open, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { check, hex, IO, Stop, usage, type Data } from './io.mts'
import { badge, bytes, fields, heading, type Result } from './output.mts'
import { starter } from './setup/create.mts'
import { releaseBytes, source } from './update.mts'

const filename = 'homelab-installer.iso'
const mismatch = 'ISO size or SHA-256 mismatch. Do not flash this file.'
const safeToken = /^[A-Za-z0-9._/\\:-]+$/

// Single quotes protect spaces and metacharacters (&, $, etc.) in Bash, Zsh
// and PowerShell. Fall back to non-echoed guidance when a path contains "'".
function commandArg(path: string): string | null {
  if (path === filename) return ''
  if (safeToken.test(path)) return ' ' + path
  if (!path.includes("'")) return ` '${path}'`
  return null
}

// Newest first.
async function* releases(io: IO) {
  // The default /latest release is reserved for the CLI.
  const reason = 'Could not read public USB releases from GitHub. Check network connectivity and API limits.'
  for (let page = 1; page <= 10; page++) {
    const list = await io.request('api.github.com', `/repos/${source}/releases?per_page=100&page=${page}`, { reason })
    check(Array.isArray(list), reason)
    for (const release of list) {
      if (release?.draft !== false || release.prerelease !== false ||
        typeof release.tag_name !== 'string' || !/^homelab-usb-[0-9a-f]{40}$/.test(release.tag_name)) continue
      const tag = release.tag_name as string
      const url = `https://github.com/${source}/releases/download/${tag}/${filename}`
      const assets = release.assets?.filter((a: Data) => a.name === filename)
      const asset = assets?.[0]
      check(tag === 'homelab-usb-' + release.target_commitish && assets?.length === 1 && asset.state === 'uploaded' &&
        asset.browser_download_url === url && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size < 2 ** 31 &&
        typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(asset.digest),
      'Invalid USB release metadata. Check the official GitHub release before proceeding.')
      yield { tag, url, size: asset.size as number, sha256: asset.digest.slice(7) as string }
    }
    if (list.length < 100) return
  }
}

async function latest(io: IO) {
  for await (const release of releases(io)) return release
  throw new Stop('No public USB installer has been released yet. Check the upstream Enrollment workflow.', 'not_released')
}

type Media = Awaited<ReturnType<typeof latest>>

async function digest(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

// An ISO saved before the newest release is still a genuine installer.
async function older(io: IO, file: string, size: number) {
  if (size >= 2 ** 31) return
  try {
    const sha256 = await digest(file)
    for await (const release of releases(io)) if (release.size === size && release.sha256 === sha256) return release.tag
  } catch (error) { io.diagnostics.capture('Look for an older installer release', error) }
}

// Publish only a verified file and never replace one that appeared meanwhile.
async function publish(partial: string, file: string) {
  try { return await link(partial, file) }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw error }
  // exFAT drives and some network folders have no hard links. Reserve the
  // name first, then rename over that empty placeholder.
  await (await open(file, 'wx', 0o600)).close()
  try { await rename(partial, file) }
  catch (error) {
    await unlink(file)
    throw error
  }
}

async function verify(file: string, release: Media) {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(file)) {
    size += chunk.length
    check(size <= release.size, mismatch)
    hash.update(chunk)
  }
  const found = hash.digest('hex')
  check(size === release.size && found === release.sha256, mismatch + '\nExpected ' + release.size + ' bytes, SHA-256 ' +
    release.sha256 + '\nRead ' + size + ' bytes, SHA-256 ' + found)
}

async function save(io: IO, file: string, release: Media) {
  const partial = join(dirname(file), '.homelab-' + hex(12) + '.part')
  const handle = await open(partial, 'wx', 0o600)
  const bar = io.progress(release.size, `Downloading ${bytes(release.size)}...`)
  try {
    try {
      let received = 0
      for await (const chunk of releaseBytes(release, 60 * 60_000, io.diagnostics)) {
        await handle.writeFile(chunk)
        received += chunk.length
        bar.advance(chunk.length, `Downloading ${bytes(received)} of ${bytes(release.size)}`)
      }
      await handle.sync()
      bar.done(`Downloaded ${bytes(release.size)}`)
    } catch (err) {
      io.diagnostics.capture('Download the installer', err)
      bar.fail('Download stopped')
      throw err
    } finally { await handle.close() }
    const spin = io.spin('Verifying SHA-256 checksum from disk...')
    try {
      await verify(partial, release)
      await publish(partial, file)
      spin.done('SHA-256 verified')
    } catch (err) {
      io.diagnostics.capture('Verify and save the installer', err)
      spin.fail('Verification failed')
      throw err
    }
  } finally {
    try { await unlink(partial) }
    catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') io.diagnostics.capture('Remove the partial installer download', err)
    }
  }
}

export async function usb(io: IO, action: string, path = filename, preview = false): Promise<Result> {
  const file = resolve(io.cwd, path)
  usage(/\.iso$/i.test(file) && !/[\x00-\x1f\x7f]/.test(file) && (process.platform !== 'win32' ||
    (!/^\\\\[.?]\\/.test(file) && !file.slice(2).includes(':') && !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(basename(file)))),
  'Choose an .iso file on your computer.')
  const existing = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw new Stop('Could not inspect that path. ' + io.diagnostics.describe(error))
    return undefined
  })
  check(!existing || existing.isFile(), 'Choose a regular .iso file. Symlinks and raw devices are not accepted.')
  check(action !== 'verify' || existing, 'ISO file not found. Run homelab usb download or pass the file path.')
  const spin = io.spin('Checking latest installer release on GitHub...')
  let release: Media
  try {
    release = await latest(io)
    spin.done('Found release ' + release.tag)
  } catch (err) {
    spin.fail('Could not fetch release info')
    throw err
  }
  // Labs pin their workflows to the CLI's revision. The image is released on
  // its own schedule, so show both instead of implying they match.
  const image = release.tag.slice(-40)
  let lab: string | undefined
  try { lab = starter().revision } catch (error) { io.diagnostics.capture('Read the starter revision', error) }
  const summary = fields({
    Release: release.tag,
    ...(lab && lab !== image && { 'Built from': `${image.slice(0, 8)}. This CLI creates labs from ${lab.slice(0, 8)}` }),
    File: file,
    Size: `${bytes(release.size)} (${release.size} bytes)`,
    'SHA-256': release.sha256,
  })
  const data = { ...release, file, revision: image, labRevision: lab }
  const arg = commandArg(path)
  if (preview) {
    return {
      data: { ...data, wouldDownload: !existing },
      text: [
        heading('Installer ISO preview'),
        summary,
        existing
          ? (arg !== null ? `File already exists. Run homelab usb verify${arg} to verify it in place.` : 'File already exists. Run homelab usb verify with the same file path to verify it in place.')
          : (arg !== null ? `Run homelab usb download${arg} to download and verify this ISO. Flashing a USB drive is a separate step.` : 'Run homelab usb download with the same file path to download and verify this ISO. Flashing a USB drive is a separate step.'),
      ].join('\n\n'),
    }
  }
  if (!existing) {
    if (!io.interactive && !io.yes) throw new Stop('Approval required before downloading the installer ISO.', 'input_required', 3, {
      resolution: arg !== null
        ? `Preview with homelab usb download${arg} --dry-run first, then add --yes once approved.`
        : 'Preview with homelab usb download --dry-run using the same file path, then add --yes once approved.',
      effect: `Downloads and verifies ${bytes(release.size)} to ${file}. Flashing a USB drive is a separate step.`,
      retry: (arg !== null ? `homelab usb download${arg} --dry-run` : 'homelab usb download --dry-run') + (io.json ? ' --json' : io.nonInteractive ? ' --no-input' : ''),
    })
    io.note(summary + '\n\nSaves and verifies the image on this computer. Flashing a USB drive is a separate step.', 'Download installer ISO')
    await io.confirm('Download and verify this installer ISO?', {
      allowYes: true, active: 'Yes, download', inactive: 'No, cancel',
    })
  }
  try {
    if (existing) {
      const checkSpin = io.spin('Verifying existing ISO against ' + release.tag + '...')
      try {
        check(existing.size === release.size, mismatch + ' Expected ' + release.size + ' bytes, found ' + existing.size + '.')
        await verify(file, release)
        checkSpin.done('ISO verified')
      } catch (err) {
        checkSpin.fail('ISO does not match the newest release')
        const tag = err instanceof Stop && await older(io, file, existing.size)
        if (tag) throw new Stop(`This is a genuine older installer, ${tag}. The newest is ${release.tag}. ` +
          'Run homelab usb download with a new file name to get it.', 'outdated', 4)
        throw err
      }
    } else {
      await save(io, file, release)
    }
  } catch (error) {
    if (error instanceof Stop) throw error
    io.diagnostics.capture('Read or save the ISO', error)
    throw new Stop('Could not read or save the ISO. Check connectivity, free disk space and folder permissions, or choose a new local path.')
  }
  return {
    data: { ...data, downloaded: !existing, verified: true },
    text: [
      heading(existing ? 'Installer ISO verified' : 'Installer ISO downloaded and verified', badge('SHA-256 matched GitHub release', 'good')),
      summary,
      'Next step  Flash this ISO to a USB drive (see https://github.com/' + source + '/blob/main/docs/operations.md#usb-image), then check homelab enrollment status before booting.',
    ].join('\n\n'),
  }
}
