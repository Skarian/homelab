import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { attempt, read, run } from '../run.ts'

const api = 'https://api.cloudflare.com/client/v4'
const packagedWorker = new URL('../worker.form', import.meta.url)

export interface Domain {
  id: string
  name: string
  account: { id: string }
}

interface Token {
  id: string
  value: string
}

export function signIn(): void {
  const [program, ...args] = cloudflareCommand()
  run(program, ...args, 'auth', 'login', '--force')
}

export function listDomains(): Domain[] {
  return cf('zones list --status active --order name --per-page 50')
}

export function useAccountOf(domain: Domain): void {
  process.env.CLOUDFLARE_ACCOUNT_ID = domain.account.id
}

export function canCreateTokens(): boolean {
  const [program, ...args] = cloudflareCommand()
  const list = ['accounts', 'tokens', 'permission-groups', 'list']
  return attempt(program, [...args, ...list]).status === 0
}

export function createStorage(domain: Domain, bucket: string) {
  const { buckets } = cf<{ buckets: { name: string }[] }>('r2 buckets list --name-contains', bucket)
  if (!buckets.some(({ name }) => name === bucket)) cf('r2 buckets create --name', bucket)
  const account = domain.account.id
  const token = createToken(
    bucket,
    `com.cloudflare.edge.r2.bucket.${account}_default_${bucket}`,
    'Workers R2 Storage Bucket Item Write',
  )
  return {
    address: `https://${account}.r2.cloudflarestorage.com`,
    accessKeyId: token.id,
    secretAccessKey: createHash('sha256').update(token.value).digest('hex'),
  }
}

export async function publishWorker(
  domain: Domain,
  name: string,
  secrets: Record<string, string>,
): Promise<void> {
  const account = domain.account.id
  const inAnHour = new Date(Date.now() + 60 * 60 * 1000).toISOString().replace(/\.\d+/, '')
  const token = createToken(
    `${name}-setup`,
    `com.cloudflare.api.account.${account}`,
    'Workers Scripts Write',
    '--expires-on',
    inAnHour,
  )
  try {
    const script = await workerWithSecrets(secrets)
    await put(token, `/accounts/${account}/workers/scripts/${name}`, script)
    const address = {
      enabled: true,
      previews_enabled: false,
      hostname: `enroll.${domain.name}`,
      service: name,
      zone_id: domain.id,
      zone_name: domain.name,
    }
    await put(token, `/accounts/${account}/workers/domains`, JSON.stringify(address))
  } finally {
    cf('accounts tokens delete --force', token.id)
  }
}

async function workerWithSecrets(secrets: Record<string, string>): Promise<FormData> {
  const content = readFileSync(packagedWorker)
  const boundary = content.toString('utf8', 2, content.indexOf('\r\n'))
  const headers = { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  const form = await new Response(content, { headers }).formData()
  const metadata = JSON.parse(String(form.get('metadata')))
  metadata.bindings = metadata.bindings.map((binding: { name: string }) => {
    const text = secrets[binding.name]
    return text ? { type: 'secret_text', name: binding.name, text } : binding
  })
  form.set('metadata', JSON.stringify(metadata))
  return form
}

async function put(token: Token, path: string, body: FormData | string): Promise<void> {
  const headers = new Headers({ Authorization: `Bearer ${token.value}` })
  if (typeof body === 'string') headers.set('Content-Type', 'application/json')
  const response = await fetch(api + path, { method: 'PUT', headers, body })
  if (!response.ok) throw new Error(`Cloudflare: ${await response.text()}`)
}

function createToken(
  name: string,
  resource: string,
  permission: string,
  ...options: string[]
): Token {
  const groups = cf<{ id: string; name: string }[]>('accounts tokens permission-groups list')
  const id = groups.find((group) => group.name === permission)?.id
  if (!id) throw new Error(`Cloudflare has no permission named "${permission}"`)
  const policy = { effect: 'allow', resources: { [resource]: '*' }, permission_groups: [{ id }] }
  const policies = JSON.stringify([policy])
  return cf('accounts tokens create --name', name, '--policies', policies, ...options)
}

function cf<Reply>(command: string, ...values: string[]): Reply {
  const [program, ...args] = cloudflareCommand()
  return JSON.parse(read(program, ...args, ...command.split(' '), ...values) || 'null')
}

function cloudflareCommand(): [string, ...string[]] {
  if (process.platform !== 'win32') return ['cf']
  const folder = dirname(read('where', 'cf').split(/\r?\n/)[0] ?? '')
  return [process.execPath, join(folder, 'node_modules', 'cf', 'bin', 'cf')]
}
