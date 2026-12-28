import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { link, lstat, open, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { check, hex, IO, Stop, usage, type Data } from './io.mts'
import { fields, type Result } from './output.mts'
import { releaseBytes, source } from './update.mts'

const filename = 'homelab-installer.iso'
const mismatch = 'ISO size or SHA-256 mismatch. Do not flash this file.'

async function latest(io: IO) {
  // The default /latest release is reserved for the CLI.
  const reason = 'Cannot read public USB releases. Check GitHub connectivity and anonymous API limits.'
  for (let page = 1; page <= 10; page++) {
    const list = await io.request('api.github.com', `/repos/${source}/releases?per_page=100&page=${page}`, { reason })
    check(Array.isArray(list), reason)
    const release = list.find(r => r?.draft === false && r.prerelease === false &&
      typeof r.tag_name === 'string' && /^homelab-usb-[0-9a-f]{40}$/.test(r.tag_name))
    if (release) {
      const tag = release.tag_name as string
      const url = `https://github.com/${source}/releases/download/${tag}/${filename}`
      const assets = release.assets?.filter((a: Data) => a.name === filename)
      const asset = assets?.[0]
      check(tag === 'homelab-usb-' + release.target_commitish && assets?.length === 1 && asset.state === 'uploaded' &&
        asset.browser_download_url === url && Number.isSafeInteger(asset.size) && asset.size > 0 && asset.size < 2 ** 31 &&
        typeof asset.digest === 'string' && /^sha256:[0-9a-f]{64}$/.test(asset.digest),
      'Invalid USB release metadata. Check the official GitHub release before proceeding.')
      return { tag, url, size: asset.size as number, sha256: asset.digest.slice(7) as string }
    }
    if (list.length < 100) break
  }
  throw new Stop('No public USB installer has been released yet. Check the upstream Enrollment workflow.', 'not_released')
}

type Media = Awaited<ReturnType<typeof latest>>

async function verify(file: string, release: Media) {
  const hash = createHash('sha256')
  let size = 0
  for await (const bytes of createReadStream(file)) {
    size += bytes.length
    check(size <= release.size, mismatch)
    hash.update(bytes)
  }
  check(size === release.size && hash.digest('hex') === release.sha256, mismatch)
}

async function save(io: IO, file: string, release: Media) {
  const partial = join(dirname(file), '.homelab-' + hex(12) + '.part')
  const handle = await open(partial, 'wx', 0o600)
  try {
    try {
      let received = 0, reportAt = 10
      for await (const chunk of releaseBytes(release, 60 * 60_000)) {
        await handle.writeFile(chunk)
        received += chunk.length
        const percent = Math.floor(received * 100 / release.size)
        if (percent >= reportAt) { io.log('Downloaded ' + percent + '%'); reportAt = percent + 10 }
      }
      await handle.sync()
    } finally { await handle.close() }
    io.log('Verifying the downloaded ISO from disk…')
    await verify(partial, release)
    // Publish only a verified file. Even if someone created the target
    // during the transfer, a hard link cannot replace it.
    await link(partial, file)
  } finally { await unlink(partial) }
}

export async function usb(io: IO, action: string, path = filename, preview = false): Promise<Result> {
  const file = resolve(io.cwd, path)
  usage(/\.iso$/i.test(file) && !/[\x00-\x1f\x7f]/.test(file) && (process.platform !== 'win32' ||
    (!/^\\\\[.?]\\/.test(file) && !file.slice(2).includes(':') && !/^(con|prn|aux|nul|com\d|lpt\d)\./i.test(basename(file)))),
  'Choose an .iso file on your computer.')
  const existing = await lstat(file).catch(error => {
    if (error.code !== 'ENOENT') throw new Stop('Cannot inspect the ISO path. Check directory permissions.')
    return undefined
  })
  check(!existing || existing.isFile(), 'Choose a regular ISO file. Links and devices are refused.')
  check(action !== 'verify' || existing, 'ISO not found. Use homelab usb download or specify the file path.')
  const release = await latest(io)
  const summary = fields({ Release: release.tag, File: file, Bytes: release.size, 'SHA-256': release.sha256 })
  const data = { ...release, file }
  if (preview) return { data: { ...data, wouldDownload: !existing }, text: summary + '\n' +
    (existing ? 'Would verify the existing file without replacing it.' : 'Would download and verify this file. No USB drive will be written.') }
  if (!existing) {
    if (!io.interactive && !io.yes) throw new Stop('Review the ISO download with the owner first.', 'input_required', 3, {
      resolution: 'Use homelab usb download --dry-run with the same file path. Add --yes only after approval.',
      effect: `Save and verify ${release.size} bytes at ${file}. No drive will be flashed.`,
      retry: 'homelab usb download --dry-run' + (io.json ? ' --json' : ''),
    })
    io.log(summary)
    await io.confirm('Download and verify the ISO here? No drive will be flashed.', true)
  }
  try {
    if (existing) { check(existing.size === release.size, mismatch); await verify(file, release) }
    else await save(io, file, release)
  } catch (error) {
    if (error instanceof Stop) throw error
    throw new Stop('Could not read or save the ISO. Check connectivity, free space and permissions. Choose a new path on a local disk.')
  }
  return { data: { ...data, downloaded: !existing, verified: true },
    text: summary + '\nVerified against GitHub. No USB drive was written.' }
}
