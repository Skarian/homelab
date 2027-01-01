import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { join } from 'node:path'
import { check, decode, IO, localFile, outsideCheckout, retried, Stop, transient, type Strings } from '../io.mts'
import { Environment } from '../github.mts'
import { bytes, fields } from '../output.mts'
import { Journal, Vault } from '../vault.mts'
import { email } from './access.mts'
import { ownerCopy } from './setup-copy.mts'

const clientId = /^([0-9]+)-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/
const field = 'rclone-config'
const scope = 'https://www.googleapis.com/auth/drive.file'
const form = { 'Content-Type': 'application/x-www-form-urlencoded' }
// Google's Personal mode shortcut for desktop clients. The Workspace API
// preset includes Drive. Only rclone requests user access, scoped to drive.file.
const personal = 'https://console.cloud.google.com/auth/overview/personal?apis=ws&clientType=desktop'

export function driveConnections(lab: Vault, staging?: Vault) {
  const connections = [
    { label: 'VM backups', vault: lab, title: 'vm-backup' },
    { label: 'disposable tests', vault: lab, title: 'backup' },
  ]
  if (staging) connections.push({ label: 'interactive staging', vault: staging, title: 'backup' })
  return connections
}

// Only a single personal Drive remote is permitted. Do not accept arbitrary
// rclone directives, helper commands, other remotes or broad/shared grants.
export function parseDrive(config: string) {
  const rows = config.trim().split(/\r?\n/).map(line => line.trim()).filter(line => line && !/^[#;]/.test(line))
  const reason = 'Use one dedicated personal gdrive remote with only drive.file.'
  check(rows.shift() === '[gdrive]', reason)
  const drive: Strings = {}
  for (const row of rows) {
    const pair = /^(type|scope|client_id|client_secret|token|team_drive)\s*=\s*(.*)$/.exec(row)
    check(pair && !Object.hasOwn(drive, pair[1]), reason)
    drive[pair[1]] = pair[2]
  }
  check(drive.type === 'drive' && drive.scope === 'drive.file' && clientId.test(drive.client_id) &&
    drive.client_secret && !drive.team_drive, reason)
  const refresh = decode(drive.token, 'Invalid rclone OAuth data.')?.refresh_token
  check(typeof refresh === 'string' && refresh, 'The Google Drive client needs offline access.')
  return { ...drive, client: drive.client_id, secret: drive.client_secret, refresh,
    project: clientId.exec(drive.client_id)![1], team: Object.hasOwn(drive, 'team_drive') }
}

// Read only the entries already approved for this setup. Do not refresh a
// Google token or launch a browser to validate a preview.
export function savedDriveProjects(lab: Vault, staging?: Vault, env?: Environment, report?: (error: Stop) => void) {
  const projects = new Set<string>()
  for (const { vault, title } of driveConnections(lab, staging)) {
    const config = vault.get(title, field)
    if (!config) continue
    try {
      const { project, client } = parseDrive(config)
      check(!projects.has(project), 'Use a separate Google Cloud project for each backup client.')
      projects.add(project)
      if (vault === staging && env) checkStaging(env, client, vault.get(title, 'homelab-account'))
    } catch (error) {
      if (!(error instanceof Stop)) throw error
      const issue = new Stop(`Check ${vault.name}/${title}/${field}. ${error.message}`)
      if (!report) throw issue
      report(issue)
    }
  }
  return projects
}

function checkStaging(env: Environment, client: string, owner?: string) {
  check(['', client].includes(env.get('STAGING_DRIVE_CLIENT_ID')) &&
    (!owner || ['', owner].includes(env.get('STAGING_DRIVE_ACCOUNT'))), 'Unexpected staging Google Drive grant.')
}

// Inspect names and file metadata only while the approved Google step is
// open. Never choose between multiple new files or follow a symlink.
function downloadedClient(io: IO, since: number) {
  const folder = join(io.home, 'Downloads')
  try {
    if (!existsSync(folder) || !lstatSync(folder).isDirectory()) return null
    const matches = []
    for (const name of readdirSync(folder)) {
      const match = /^client_secret_(.+?)(?: ?\(\d+\))?\.json$/.exec(name)
      if (!match || !clientId.test(match[1])) continue
      const path = join(folder, name)
      const stat = lstatSync(path)
      if (stat.isFile() && stat.birthtimeMs >= since && stat.size > 0 && stat.size < 131072)
        matches.push({ path: localFile(path), client: match[1], size: stat.size, modified: stat.mtimeMs })
    }
    if (matches.length === 1) return matches[0]
    if (matches.length > 1) return null
  } catch (error) { io.diagnostics.capture('Look for the Google client in Downloads', error); return null }
}

async function desktopClient(io: IO, label: string, step: string) {
  const since = Date.now()
  io.guide(personal, [
    '1. Sign in with your personal Google account. Drive is in the Workspace API group.',
    '2. If Google selects an existing project, choose “Create a new project”.',
    '3. Choose Desktop app. If asked for a name, use “Homelab ' + label + '”.',
    '4. Review the terms, click Continue, then Download JSON.',
    '',
    ownerCopy.googleWait,
    'Press Enter to choose an existing file or a different folder.',
  ].join('\n'), 'Google Drive · ' + label + ' (' + step + ')')
  let previous = downloadedClient(io, since)
  let download: ReturnType<typeof downloadedClient>
  if (previous !== null) await io.waitForDownload('Waiting for the Google download. Press Enter to choose a file.', () => {
    const candidate = downloadedClient(io, since)
    if (candidate === null) { previous = null; return true }
    if (candidate && previous?.path === candidate.path && previous.size === candidate.size &&
        previous.modified === candidate.modified) { download = candidate; return true }
    previous = candidate
    return false
  })
  if (!download && previous === null)
    io.step('Couldn’t identify a single new Google file in Downloads. Choose the file you just saved.')
  const path = download?.path ?? await io.file('Path to the Desktop client JSON for ' + label, /.+\.json$/i, true)
  if (download) {
    outsideCheckout(path)
    const current = downloadedClient(io, since)
    check(current?.path === path && current.size === download.size && current.modified === download.modified,
      'The Google download changed. Run setup again and choose the file.')
  }
  const app = decode(readFileSync(path, 'utf8'), 'Choose a Google Desktop client JSON file.')?.installed
  io.diagnostics.protectFields(app)
  check(typeof app?.client_id === 'string' && clientId.test(app.client_id) &&
    typeof app.client_secret === 'string' && /^[a-zA-Z0-9_.-]{8,}$/.test(app.client_secret),
    'Choose a Google Desktop client JSON containing both client_id and client_secret.')
  check(!download || download.client === app.client_id, 'The downloaded Google client does not match its filename.')
  return { client: app.client_id as string, secret: app.client_secret as string }
}

async function authorize(io: IO, label: string, step: string, projects: Set<string>,
  stage?: Environment, prior?: ReturnType<typeof parseDrive>) {
  let selected = prior ?? await desktopClient(io, label, step)
  if (!prior) {
    while (projects.has(clientId.exec(selected.client)![1])) {
      io.warn('That project already belongs to another connection. Choose “Create a new project” in Google.')
      await io.confirm('Open Google to create a separate project for ' + label + '?', {
        active: 'Yes, reopen Google', inactive: 'Stop setup',
        cancelMessage: 'Use a separate Google Cloud project for ' + label + '. ' + (io.cancelHint ?? ''),
      })
      selected = await desktopClient(io, label, step)
    }
    if (stage) checkStaging(stage, selected.client)
  }
  const { client, secret } = selected
  const spin = io.spin('Approve ' + label + ' in your browser with ' +
    (prior ? 'the original Google account.' : 'the account you used to create the app.'))
  const dir = mkdtempSync(join(tmpdir(), 'homelab-oauth-'))
  try {
    const config = join(dir, 'rclone.conf')
    writeFileSync(config, '', { flag: 'wx', mode: 0o600 })
    await io.run('rclone', ['config', 'create', 'gdrive', 'drive', 'scope', 'drive.file', '--config', config], {
      env: { RCLONE_CONFIG_GDRIVE_CLIENT_ID: client, RCLONE_CONFIG_GDRIVE_CLIENT_SECRET: secret },
      timeout: 600, reason: 'Google Drive sign-in stopped. Use the account that created this Personal app or the original account for an existing connection.',
    })
    const tokens = [...readFileSync(config, 'utf8').matchAll(/^token[ \t]*=[ \t]*(.+)$/gm)]
    check(tokens.length === 1, 'Expected one rclone token.')
    const next = `[gdrive]\ntype = drive\nclient_id = ${client}\nclient_secret = ${secret}\nscope = drive.file\ntoken = ${tokens[0][1]}\n`
    const fresh = parseDrive(next)
    check(!prior || (fresh.client === prior.client && fresh.refresh !== prior.refresh),
      'Google did not return a fresh offline grant for the original app. Retry sign-in.')
    spin.done(`Authorized ${label}`)
    return next + (prior?.team ? 'team_drive =\n' : '')
  } catch (err) {
    spin.fail(`Google Drive sign-in stopped for ${label}`)
    throw err
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function grant(io: IO, config: string) {
  const { client, secret, refresh, project } = parseDrive(config)
  // A renewal or an account check can be repeated without another sign-in.
  const read = <T,>(task: () => Promise<T>) => retried(io, task, 3)
  const result = await read(() => io.request('oauth2.googleapis.com', '/token', {
    method: 'POST', headers: form, accept: [200, 400], data: new URLSearchParams({ client_id: client, client_secret: secret,
      grant_type: 'refresh_token', refresh_token: refresh }).toString(),
    reason: 'Google could not renew Drive access. Check the original Google app and try again.',
  }))
  // Only a rejected refresh token warrants new consent. Don't turn network
  // or client errors into repeated browser prompts or expose Google's reply.
  if (result?.error === 'invalid_grant' && !result.access_token) return null
  const bearer = result?.access_token
  check(!result?.error && typeof bearer === 'string' && bearer,
    'Google could not renew Drive access. Check the original Google app and its saved credentials.')
  const info = await read(() => io.request('oauth2.googleapis.com', '/tokeninfo', {
    method: 'POST', headers: form, bearer, data: '', reason: 'Could not verify the Google OAuth grant.',
  }))
  check(info.aud === client && (info.azp ?? client) === client && info.scope === scope,
    'Google granted the wrong app or extra scopes. Revoke the unintended grant before retrying.')
  const api = (route: string, data?: unknown, accept?: number[]) => io.request('www.googleapis.com', '/drive/v3/' + route, {
    bearer, method: data ? 'POST' : 'GET', data, accept, reason: 'Could not verify Google Drive ownership or isolation.',
  })
  const about = () => read(() => api('about?fields=user(permissionId,emailAddress),storageQuota(limit,usage)', undefined, [200, 403]))
  let details = await about()
  // A project can be created even when Google's automatic API activation fails.
  // Keep the browser grant in memory and retry without making another client.
  const has = (entries: unknown, reason: string) =>
    Array.isArray(entries) && entries.some(entry => entry?.reason === reason)
  const disabled = () => has(details?.error?.errors, 'accessNotConfigured') || has(details?.error?.details, 'SERVICE_DISABLED')
  if (disabled()) {
    io.guide('https://console.cloud.google.com/apis/library/drive.googleapis.com?project=' + project,
      'Click Enable, then return here to finish connecting this account.', 'Enable the Google Drive API')
    await io.confirm('Ready to check Drive again?', { active: 'Yes, retry', inactive: 'Stop setup' })
    await io.stage('Waiting for Google to turn on the Drive API...', async () => {
      details = await about()
      for (let tries = 1; disabled() && tries < 12; tries++) {
        await delay(io.pollDelay)
        details = await about()
      }
    })
    if (disabled()) throw new Stop('Google has not turned on the Drive API yet. Allow a few minutes, then run the same command again.', 'provider')
  }
  check(!details?.error, 'Google could not open My Drive. Check your Drive access and Google API quota, then retry.')
  const owner = details?.user?.permissionId
  check(typeof owner === 'string' && /^[\w-]{5,100}$/.test(owner), 'Missing Google Drive account identity.')
  return { client, project, owner, address: details.user.emailAddress, quota: details.storageQuota, api }
}

function storage(quota?: Strings) {
  // Google One shares space with Gmail and Photos. usageInDrive alone would
  // overstate the space available to a backup.
  if (!quota || ![quota.limit, quota.usage].every(n => typeof n === 'string' && /^\d{1,19}$/.test(n)))
    return 'Google did not report available space'
  const size = (n: bigint) => n >= 2 ** 40 ? (Number(n) / 2 ** 40).toFixed(2) + ' TiB' : bytes(Number(n))
  const limit = BigInt(quota.limit), used = BigInt(quota.usage)
  return size(limit > used ? limit - used : 0n) + ' free of ' + size(limit)
}

type DriveAccess = NonNullable<Awaited<ReturnType<typeof grant>>>

async function reviewAccount(io: IO, label: string, access: DriveAccess,
  previous: string, mode: 'new' | 'reconnect' | 'saved', approved: Set<string>) {
  check(!previous || previous === access.owner, 'Sign in with the original Google Drive account for ' + label + '.')
  // A fresh login can't prove which account an older unpinned grant used.
  const confirmOriginal = mode === 'reconnect' && !previous
  if (approved.has(access.owner) && !confirmOriginal) return true
  const identified = typeof access.address === 'string' && email.test(access.address)
  check(previous || identified, 'Google did not share an email address. Confirm your account in Google Drive and retry before saving this connection.')
  if (approved.size && !approved.has(access.owner)) io.warn('Google returned a different account for ' + label + '.')
  if (io.interactive) io.note(fields({
    Account: identified ? access.address : 'Previously verified Google account',
    Destination: 'My Drive',
    Storage: storage(access.quota),
    Access: 'Files this app creates or you share with it',
  }), 'Google Drive · ' + label)
  if (confirmOriginal) {
    await io.confirm('Is this the original Google account for ' + label + '?', {
      active: 'Yes, save this sign-in', inactive: 'Stop setup',
    })
  } else if (!previous) {
    const choice = await io.choose('Use this Google account for ' + label + '?', [
      { value: 'save', label: 'Yes, use My Drive' },
      { value: 'stop', label: 'Stop setup' },
      ...(mode === 'new' ? [{ value: 'retry', label: 'Choose another account', hint: 'opens Google to create a new Personal project' }] : []),
    ], 'stop')
    if (mode === 'new' && choice === 'retry') return false
    if (choice !== 'save') throw new Stop(io.cancelHint ?? 'Stopped before saving this account.', 'cancelled', 130)
  }
  approved.add(access.owner)
  return true
}

async function sentinel(api: DriveAccess['api'], name: string, create: boolean): Promise<string> {
  check(/^homelab-sentinel-[a-z0-9]{26}$/.test(name), 'Invalid ownership marker.')
  const q = `name = '${name}' and trashed = false and appProperties has { key='lab' and value='${name}' }`
  const found = await api('files?' + new URLSearchParams({ q, fields: 'nextPageToken,files(id,ownedByMe)' }))
  const files = found.files
  check(!found.nextPageToken && files.length <= 1, 'Remove duplicate homelab isolation marker files in Google Drive.')
  if (!files.length && create) {
    await api('files', { name, appProperties: { lab: name } })
    return sentinel(api, name, false)
  }
  check(files[0]?.ownedByMe && /^[\w-]{10,200}$/.test(files[0].id), 'Restore the owner-created production Drive marker file.')
  return files[0].id
}

export async function drive(journal: Journal, live: boolean, staging?: Vault, env?: Environment, operation?: string) {
  // Reserve all saved projects up front. A partial setup may already have a
  // grant for a later step, even if the very first client is missing.
  const projects = savedDriveProjects(journal.vault, staging, env)
  const connections = driveConnections(journal.vault, staging)
  const approved = new Set<string>()
  const needed = connections.filter(({ vault, title }) => !vault.get(title, field)).length
  let step = 0
  async function connect({ label, vault, title }: typeof connections[number]) {
    const saved = vault.get(title, field)
    const stage = vault === staging ? env : undefined
    const rotate = operation && vault.get(title, 'homelab-consent') !== operation
    const io = vault.io
    const previous = vault.get(title, 'homelab-account')
    const progress = saved ? '' : ++step + ' of ' + needed
    const current = saved && !rotate ? await grant(io, saved) : undefined
    const mode = !saved ? 'new' : current === null ? 'reconnect' : 'saved'
    if (mode === 'reconnect') {
      // A commissioned PBS writer must switch credentials through Deploy.
      if (live && title === 'vm-backup' && !operation) {
        check(previous, 'Google rejected the backup sign-in and the saved account ID is missing. Check the original vm-backup item in 1Password history before reconnecting a live backup VM.')
        throw new Stop('Google rejected the backup sign-in. With backup deployments enabled, run homelab credentials rotate drive to update 1Password and the backup VM together.')
      }
      io.warn('Google rejected the saved sign-in for ' + label + '. Use the original account when your browser opens.')
      await io.confirm('Reconnect ' + label + ' with the same Google app and save verified access in 1Password?', {
        active: 'Yes, sign in', inactive: 'Stop setup',
      })
    }
    let config = saved, access: DriveAccess
    do {
      if (!current) config = await authorize(io, label, progress, projects, stage, saved ? parseDrive(saved) : undefined)
      let verified = current
      try { verified ??= await grant(io, config) }
      catch (error) {
        // Keep a finished sign-in when Google is only slow to answer. Without
        // an account ID, the next run checks and confirms it before use.
        // Staging must first prove its isolation, so it signs in again.
        if (!saved && !stage && transient(error)) {
          await vault.put(title, { [field]: config })
          ;(error as Stop).message += '\nThe ' + label + ' sign-in is saved in 1Password. Run the same command to continue without signing in again.'
        }
        throw error
      }
      check(verified, 'Google rejected the new sign-in for ' + label + '. Check access to the original app before retrying.')
      access = verified
      if (stage) checkStaging(stage, access.client, access.owner)
    } while (!await reviewAccount(io, label, access, previous, mode, approved))
    projects.add(access.project)
    const save = async () => {
      if (config !== saved || !previous) await vault.put(title, { [field]: config, 'homelab-account': access.owner,
        ...(operation && { 'homelab-consent': operation }) })
      if (!saved) io.success('Saved the ' + label + ' connection in 1Password. You can remove its downloaded JSON file.')
    }
    return { ...access, save }
  }
  const production = await connect(connections[0])
  await production.save()
  const tests = await connect(connections[1])
  await tests.save()
  if (!staging || !env) return
  const trial = await connect(connections[2])
  const key = 'STAGING_DENIED_FILE', pinned = journal.state.sentinel
  const marker = await sentinel(production.api, 'homelab-sentinel-' + journal.vault.id, !pinned)
  check(!pinned || (pinned.id === marker && (!env.secrets[key] || pinned.updated === env.secrets[key])),
    'The pinned staging marker changed. Check the production Drive file and staging environment.')
  const actual = await production.api('files/' + marker + '?fields=id,trashed')
  check(actual.id === marker && actual.trashed === false &&
    await trial.api('files/' + marker + '?fields=id', undefined, [200, 404]) === null,
    'Staging can access production data or its isolation could not be confirmed.')
  // A running staging workflow may already read this vault. Publish a new
  // grant only after proving it cannot see the production marker.
  await trial.save()
  await env.setVariable('STAGING_DRIVE_CLIENT_ID', trial.client)
  await env.setVariable('STAGING_DRIVE_ACCOUNT', trial.owner)
  if (!pinned || !env.secrets[key]) {
    await env.secret(key, marker)
    journal.state.sentinel = { id: marker, updated: env.secrets[key] }
    await journal.save()
  }
}
