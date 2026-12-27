import { check, decode, IO, type Data } from '../io.mts'
import { metadata, op, opId, readField, stable } from '../vault.mts'
import { identifier } from './cloudflare.mts'
import { verifyClient } from './tailnet.mts'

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
export async function verify(io: IO, env: NodeJS.ProcessEnv) {
  const { TARGET, TICKET, OP_SERVICE_ACCOUNT_TOKEN, RECOVERY_VAULT_ID } = env
  check((TARGET === 'production' || TARGET === 'staging') && TICKET && /^[0-9a-f]{32}$/.test(TICKET) &&
    OP_SERVICE_ACCOUNT_TOKEN, 'Invalid verification request.')
  const name = TARGET === 'staging' ? env.STAGING_VAULT : env.VAULT
  check(name, 'Missing vault binding.')
  const lookup = (...args: string[]) => op(io, args, undefined, { OP_SERVICE_ACCOUNT_TOKEN, OP_ACCOUNT: '' })
  const vault = lookup('vault', 'get', name).id
  check(opId.test(vault), 'Invalid vault ID.')
  const byTitle = (title: string) => lookup('item', 'get', title, '--vault', vault, '--reveal')
  const proof = decode(readField(byTitle(metadata), 'homelab-check'))
  check(proof.ticket === TICKET && proof.repo === env.GITHUB_REPOSITORY && proof.domain === env.LAB_DOMAIN &&
    proof.environment === TARGET && proof.vault === vault, 'Wrong credential receipt.')
  const allowed = [vault]
  if (TARGET === 'production') {
    check(RECOVERY_VAULT_ID && proof.recovery === RECOVERY_VAULT_ID && opId.test(RECOVERY_VAULT_ID) &&
      vault !== RECOVERY_VAULT_ID, 'Wrong recovery vault.')
    allowed.push(RECOVERY_VAULT_ID)
  }
  check(stable(lookup('vault', 'list').map((v: Data) => v.id).sort()) === stable(allowed.sort()), 'Wrong vaults.')
  const schema = TARGET === 'staging' ? trial : production
  check(stable(Object.keys(proof.items).sort()) === stable(Object.keys(schema).sort()), 'Incomplete credential set.')
  const items: Data = {}
  for (const [title, labels] of Object.entries(schema)) {
    const item = byTitle(title)
    check(stable([item.id, item.version]) === stable(proof.items[title]) && item.title === title && item.vault.id === vault &&
      (item.state ?? 'ACTIVE') === 'ACTIVE' && labels.every(k => readField(item, k)), 'Unexpected credential item.')
    items[title] = item
  }
  if (TARGET !== 'production') return
  const account = env.CLOUDFLARE_ACCOUNT_ID, zone = env.CLOUDFLARE_ZONE_ID
  check(account && zone && identifier.test(account) && identifier.test(zone), 'Invalid provider account.')
  for (const [title, key, path] of [
    ['cloudflare', 'api-token', `accounts/${account}/workers/scripts`],
    ['cloudflare', 'api-token', `accounts/${account}/r2/buckets/homelab-recovery`],
    ['cloudflare', 'tunnels-token', `accounts/${account}/cfd_tunnel?per_page=1`],
    ['dashboards', 'dns-token', `zones/${zone}/dns_records?per_page=1`],
  ]) {
    const result = await io.request('api.cloudflare.com', '/client/v4/' + path,
      { bearer: readField(items[title], key), reason: 'Cloudflare access failed.' })
    check(result.success === true, 'Invalid Cloudflare credential.')
  }
  for (const title of ['tailscale', 'dashboards'])
    await verifyClient(io, readField(items[title], 'client-id'), readField(items[title], 'client-secret'))
  io.run('aws', ['s3api', 'list-objects-v2', '--bucket', 'homelab-state', '--max-keys', '1', '--no-paginate',
    '--endpoint-url', `https://${account}.r2.cloudflarestorage.com`], { isolated: true,
    env: { PATH: process.env.PATH!, AWS_DEFAULT_REGION: 'auto', AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ACCESS_KEY_ID: readField(items.terraform, 'access-key-id'),
      AWS_SECRET_ACCESS_KEY: readField(items.terraform, 'secret-access-key') } })
}
