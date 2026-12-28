import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { check, decode, IO, Stop, type Strings } from '../io.mts'
import { Environment } from '../github.mts'
import { Journal, stable, Vault } from '../vault.mts'

const clientId = /^([0-9]+)-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/
const field = 'rclone-config'
const scope = 'https://www.googleapis.com/auth/drive.file'
const form = { 'Content-Type': 'application/x-www-form-urlencoded' }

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
  check(typeof refresh === 'string' && refresh, 'The Drive client needs offline consent.')
  return { ...drive, client: drive.client_id, secret: drive.client_secret, refresh,
    project: clientId.exec(drive.client_id)![1], team: Object.hasOwn(drive, 'team_drive') }
}

// Read only the entries already approved for this setup. Do not refresh a
// Google token or launch a browser to validate a preview.
export function savedDriveProjects(lab: Vault, staging?: Vault, env?: Environment, report?: (error: Stop) => void) {
  const entries: [Vault, string][] = [[lab, 'vm-backup'], [lab, 'backup']]
  if (staging) entries.push([staging, 'backup'])
  const projects = new Set<string>()
  for (const [vault, title] of entries) {
    const config = vault.get(title, field)
    if (!config) continue
    try {
      const { project, client } = parseDrive(config)
      check(!projects.has(project), 'Use separate Google Cloud projects for each backup client.')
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
    (!owner || ['', owner].includes(env.get('STAGING_DRIVE_ACCOUNT'))), 'Unexpected staging Drive grant.')
}

async function authorize(io: IO, label: string, projects: Set<string>, stage?: Environment, prior?: ReturnType<typeof parseDrive>) {
  let client = prior?.client, secret = prior?.secret
  if (!client || !secret) {
    io.guide('https://console.cloud.google.com/auth/clients',
      `Google Drive for ${label}. Select a dedicated Google Cloud project. Enable the Drive API, configure an External audience, add only drive.file and publish to Production. Download a Desktop client JSON outside Git.`)
    const path = await io.file('Path to the downloaded Desktop client JSON', /.+\.json$/, true)
    const app = decode(readFileSync(path, 'utf8'), 'Choose a Google Desktop client JSON.')?.installed
    check(typeof app?.client_id === 'string' && clientId.test(app.client_id) &&
      typeof app.client_secret === 'string' && /^[a-zA-Z0-9_.-]{8,}$/.test(app.client_secret),
      'Use a Google Desktop client JSON containing both a client ID and a client secret.')
    client = app.client_id as string
    secret = app.client_secret as string
    check(!projects.has(clientId.exec(client)![1]), 'Use separate Google Cloud projects for each backup client.')
    if (stage) checkStaging(stage, client)
  }
  io.log(`Authorize ${label} in the browser opened by rclone. Use the intended Google One account.`)
  const dir = mkdtempSync(join(tmpdir(), 'homelab-oauth-'))
  try {
    const config = join(dir, 'rclone.conf')
    writeFileSync(config, '', { flag: 'wx', mode: 0o600 })
    io.run('rclone', ['config', 'create', 'gdrive', 'drive', 'scope', 'drive.file', '--config', config], {
      env: { RCLONE_CONFIG_GDRIVE_CLIENT_ID: client, RCLONE_CONFIG_GDRIVE_CLIENT_SECRET: secret },
      timeout: 600, reason: 'Drive consent failed. Verify your app is published, then retry.',
    })
    const tokens = [...readFileSync(config, 'utf8').matchAll(/^token[ \t]*=[ \t]*(.+)$/gm)]
    check(tokens.length === 1, 'Expected one rclone token.')
    const next = `[gdrive]\ntype = drive\nclient_id = ${client}\nclient_secret = ${secret}\nscope = drive.file\ntoken = ${tokens[0][1]}\n`
    const fresh = parseDrive(next)
    check(!prior || (fresh.client === prior.client && fresh.refresh !== prior.refresh),
      'Google must return a fresh offline grant for the original application. Retry consent.')
    return next + (prior?.team ? 'team_drive =\n' : '')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function grant(io: IO, config: string) {
  const { client, secret, refresh, project } = parseDrive(config)
  const result = await io.request('oauth2.googleapis.com', '/token', {
    method: 'POST', headers: form, data: new URLSearchParams({ client_id: client, client_secret: secret,
      grant_type: 'refresh_token', refresh_token: refresh }).toString(),
    reason: 'Google could not renew access. Reauthorize the original Drive app.',
  })
  const bearer = result.access_token
  check(bearer, 'No Google OAuth access token.')
  const info = await io.request('oauth2.googleapis.com', '/tokeninfo', {
    method: 'POST', bearer, data: '', reason: 'Cannot verify the Google OAuth grant.',
  })
  check(info.aud === client && (info.azp ?? client) === client && info.scope === scope,
    'Google granted the wrong client or additional scopes. Revoke the unintended grant before retrying.')
  const api = (route: string, data?: unknown, accept?: number[]) => io.request('www.googleapis.com', '/drive/v3/' + route, {
    bearer, method: data ? 'POST' : 'GET', data, accept, reason: 'Cannot confirm Drive ownership or isolation.',
  })
  const owner = (await api('about?fields=user(permissionId)')).user.permissionId
  check(typeof owner === 'string' && /^[\w-]{5,100}$/.test(owner), 'Missing Drive account identity.')
  return { client, project, owner, api }
}

async function sentinel(api: Awaited<ReturnType<typeof grant>>['api'], name: string, create: boolean): Promise<string> {
  check(/^homelab-sentinel-[a-z0-9]{26}$/.test(name), 'Invalid ownership marker.')
  const q = `name = '${name}' and trashed = false and appProperties has { key='lab' and value='${name}' }`
  const found = await api('files?' + new URLSearchParams({ q, fields: 'nextPageToken,files(id,ownedByMe)' }))
  const files = found.files
  check(!found.nextPageToken && files.length <= 1, 'Resolve duplicate Drive sentinels.')
  if (!files.length && create) {
    await api('files', { name, appProperties: { lab: name } })
    return sentinel(api, name, false)
  }
  check(files[0]?.ownedByMe && /^[\w-]{10,200}$/.test(files[0].id), 'Restore the owner-created production Drive sentinel.')
  return files[0].id
}

export async function drive(journal: Journal, staging?: Vault, env?: Environment, operation?: string) {
  // Reserve all saved projects up front. A partial setup may already have a
  // grant for a later step, even if the very first client is missing.
  const projects = savedDriveProjects(journal.vault, staging, env)
  async function connect(label: string, vault: Vault, title: string) {
    let config = vault.get(title, field)
    const stage = vault === staging ? env : undefined
    const changed = !config || (operation && vault.get(title, 'homelab-consent') !== operation)
    if (changed) config = await authorize(vault.io, label, projects, stage, config ? parseDrive(config) : undefined)
    const access = await grant(vault.io, config)
    if (stage) checkStaging(stage, access.client, access.owner)
    projects.add(access.project)
    const previous = vault.get(title, 'homelab-account')
    check(!previous || previous === access.owner, 'Select the original Google Drive account.')
    if (changed || !previous) vault.put(title, { [field]: config, 'homelab-account': access.owner,
      ...(operation && { 'homelab-consent': operation }) })
    return access
  }
  const production = await connect('production VM backups', journal.vault, 'vm-backup')
  await connect('disposable installer and backup tests', journal.vault, 'backup')
  if (!staging || !env) return
  const trial = await connect('interactive staging', staging, 'backup')
  const marker = await sentinel(production.api, 'homelab-sentinel-' + journal.vault.id, !journal.state.sentinel)
  const actual = await production.api('files/' + marker + '?fields=id,trashed')
  check(actual.id === marker && actual.trashed === false &&
    await trial.api('files/' + marker + '?fields=id', undefined, [200, 404]) === null,
    'Staging can access production data or its isolation is unconfirmed.')
  env.setVariable('STAGING_DRIVE_CLIENT_ID', trial.client)
  env.setVariable('STAGING_DRIVE_ACCOUNT', trial.owner)
  const key = 'STAGING_DENIED_FILE'
  if (!journal.state.sentinel || !env.secrets[key]) {
    await env.secret(key, marker)
    journal.state.sentinel = { id: marker, updated: env.secrets[key] }
    journal.save()
  }
  check(stable(journal.state.sentinel) === stable({ id: marker, updated: env.secrets[key] }),
    'The pinned staging sentinel changed. Check the production file and staging environment.')
}
