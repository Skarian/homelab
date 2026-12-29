import { check, decode, IO, type Data } from '../io.mts'
import { metadata, op, opId, readField, stable } from '../vault.mts'
import { identifier } from './cloudflare.mts'
import { verifyClient } from './tailnet.mts'
import { providerMessage } from '../diagnostics.mts'

export type Schema = Record<string, string[]>
export const production: Schema = {
  cloudflare: ['api-token', 'tunnels-token'], terraform: ['access-key-id', 'secret-access-key'],
  tailscale: ['client-id', 'client-secret'], dashboards: ['client-id', 'client-secret', 'dns-token', 'owner', 'email'],
  monitoring: ['password', 'email'], installer: ['otp'], github: ['actions-token'], 'deploy-token': ['password'],
  recovery: ['public-key'], backup: ['rclone-config'], 'vm-backup': ['rclone-config'],
}
export const trial: Schema = { backup: ['rclone-config', 'password'], tls: ['chain-base64', 'key-base64'] }

// Called only by the main-only workflow. The owner CLI never receives the
// service token from Actions. The two sides share the schema and item checks.
// Stage labels come only from this file's schema. A run can fail before it
// has proven the identity of either vault or acquired a private log sink.
export type ProofStatus = { stage: string, delivery?: Record<string, string> }
export async function verify(io: IO, env: NodeJS.ProcessEnv, status: ProofStatus = { stage: '' }) {
  status.stage = 'Validate the verification request and service account'
  const { TARGET, TICKET, OP_SERVICE_ACCOUNT_TOKEN, RECOVERY_VAULT_ID } = env
  check((TARGET === 'production' || TARGET === 'staging') && TICKET && /^[0-9a-f]{32}$/.test(TICKET) &&
    OP_SERVICE_ACCOUNT_TOKEN, 'Invalid verification request.')
  const name = TARGET === 'staging' ? env.STAGING_VAULT : env.VAULT
  status.stage = 'Find the configured 1Password vault'
  check(name, 'Missing vault binding.')
  const lookup = (...args: string[]) => op(io, args, undefined, { OP_SERVICE_ACCOUNT_TOKEN, OP_ACCOUNT: '' })
  const vault = (await lookup('vault', 'get', name)).id
  check(opId.test(vault), 'Invalid vault ID.')
  const byTitle = (title: string) => lookup('item', 'get', title, '--vault', vault, '--reveal')
  status.stage = 'Read homelab-setup / homelab-check'
  const proof = decode(readField(await byTitle(metadata), 'homelab-check'))
  status.stage = 'Match the receipt to this request, repository, domain, environment and vault'
  check(proof.ticket === TICKET && proof.repo === env.GITHUB_REPOSITORY && proof.domain === env.LAB_DOMAIN &&
    proof.environment === TARGET && proof.vault === vault, 'Wrong credential receipt.')
  const allowed = [vault]
  if (TARGET === 'production') {
    status.stage = 'Confirm the separate recovery vault ID'
    check(RECOVERY_VAULT_ID && proof.recovery === RECOVERY_VAULT_ID && opId.test(RECOVERY_VAULT_ID) &&
      vault !== RECOVERY_VAULT_ID, 'Wrong recovery vault.')
    allowed.push(RECOVERY_VAULT_ID)
  }
  status.stage = 'Compare the service account vault list with the expected vaults'
  check(stable((await lookup('vault', 'list')).map((v: Data) => v.id).sort()) === stable(allowed.sort()), 'Wrong vaults.')
  const schema = TARGET === 'staging' ? trial : production
  status.stage = 'Compare the credential list with the setup receipt'
  check(stable(Object.keys(proof.items).sort()) === stable(Object.keys(schema).sort()), 'Incomplete credential set.')
  const items: Data = {}
  for (const [title, labels] of Object.entries(schema)) {
    status.stage = 'Read the 1Password item ' + title
    const item = await byTitle(title)
    status.stage = 'Match the identity and version of ' + title + ' to the setup receipt'
    check(stable([item.id, item.version]) === stable(proof.items[title]) && item.title === title && item.vault.id === vault &&
      (item.state ?? 'ACTIVE') === 'ACTIVE', 'Unexpected credential item. ' + status.stage)
    for (const key of labels) {
      status.stage = 'Read the required field ' + title + ' / ' + key
      check(readField(item, key), 'Missing credential. ' + status.stage)
    }
    items[title] = item
  }
  if (TARGET !== 'production') return
  const account = env.CLOUDFLARE_ACCOUNT_ID, zone = env.CLOUDFLARE_ZONE_ID
  status.stage = 'Check Cloudflare account and zone IDs'
  check(account && zone && identifier.test(account) && identifier.test(zone), 'Invalid provider account.')
  if (env.LAB_DOMAIN) status.delivery = {
    DOMAIN: env.LAB_DOMAIN, AWS_ENDPOINT_URL_S3: `https://${account}.r2.cloudflarestorage.com`,
    AWS_ACCESS_KEY_ID: readField(items.terraform, 'access-key-id'),
    AWS_SECRET_ACCESS_KEY: readField(items.terraform, 'secret-access-key'),
    ...(env.LAB_ENABLED === 'true' && { DEPLOY_TOKEN: readField(items['deploy-token'], 'password') }),
  }
  for (const [label, title, key, path] of [
    ['Workers', 'cloudflare', 'api-token', `accounts/${account}/workers/scripts`],
    ['R2 recovery bucket', 'cloudflare', 'api-token', `accounts/${account}/r2/buckets/homelab-recovery`],
    ['tunnels', 'cloudflare', 'tunnels-token', `accounts/${account}/cfd_tunnel?per_page=1`],
    ['dashboard DNS', 'dashboards', 'dns-token', `zones/${zone}/dns_records?per_page=1`],
  ]) {
    status.stage = 'Verify Cloudflare ' + label + ' access'
    const result = await io.request('api.cloudflare.com', '/client/v4/' + path,
      { bearer: readField(items[title], key), reason: 'Cloudflare access failed.' })
    if (result.success !== true) throw new Error(status.stage + '\n' + providerMessage(JSON.stringify(result), io.diagnostics, true))
  }
  for (const title of ['tailscale', 'dashboards']) {
    status.stage = 'Exchange the Tailscale OAuth credential in ' + title
    await verifyClient(io, readField(items[title], 'client-id'), readField(items[title], 'client-secret'))
  }
  status.stage = 'List objects in the R2 state bucket'
  await io.run('aws', ['s3api', 'list-objects-v2', '--bucket', 'homelab-state', '--max-keys', '1', '--no-paginate',
    '--endpoint-url', `https://${account}.r2.cloudflarestorage.com`], { isolated: true,
    env: { PATH: process.env.PATH!, AWS_DEFAULT_REGION: 'auto', AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ACCESS_KEY_ID: readField(items.terraform, 'access-key-id'),
      AWS_SECRET_ACCESS_KEY: readField(items.terraform, 'secret-access-key') } })
}
