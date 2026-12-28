import { reviewReads } from './doctor.mts'
import { check, IO, isId, repoPattern, Stop, usage, type Data } from './io.mts'
import { hostName, Lab } from './lab.mts'
import { table, type Result } from './output.mts'

function snapshot(domain: string, response: Data) {
  const reason = 'Unexpected enrollment response. Check the lab domain and deployed Worker.'
  check(response?.domain === domain && typeof response.open === 'boolean' && typeof response.locked === 'boolean' &&
    Array.isArray(response.hosts), reason)
  const hosts = response.hosts.map(({ name, generation, recorded, state }: Data) => {
    check(typeof name === 'string' && hostName.test(name) && isId(generation) &&
      (recorded === null || isId(recorded)) &&
      ['pending', 'answered', 'registered', 'joined', 'verified'].includes(state), reason)
    return { name, generation, recorded, state }
  })
  return { url: 'https://enroll.' + domain, open: response.open, locked: response.locked, hosts }
}

function describe(view: ReturnType<typeof snapshot>) {
  const gate = !view.open ? 'closed' : view.locked ? 'locked after failed codes' : 'open'
  return [`Enrollment  ${gate}`, `USB address  ${view.url}`,
    table(['HOST', 'DECLARED', 'RECORDED', 'LAST STATE'],
      view.hosts.map(({ name, generation, recorded, state }) => [name, generation, recorded, state]))].join('\n')
}

export async function enrollment(io: IO, action: string, args: Data): Promise<Result> {
  usage(!args.repo || repoPattern.test(args.repo), 'Use owner/repository for --repo.')
  const preview = !!args['dry-run']
  const command = 'homelab enrollment ' + action + (args.repo ? ' --repo ' + args.repo : '') + (preview ? ' --dry-run' : '')
  await reviewReads(io, 'providers', 'Check the selected GitHub repository, enrollment domain and vault settings. No changes.',
    args['allow-providers'], command)
  const lab = new Lab(io, args.repo)
  await reviewReads(io, 'vaults', `Read the 1Password setup receipt and deployment login for ${lab.domain}. ` +
    '1Password may ask to unlock. Check enrollment over HTTPS using the read-only status password. No installer code is read.',
    args['allow-vaults'], command + ' --allow-providers')
  const client = lab.enrollmentClient()
  const read = async () => snapshot(lab.domain, await client.read())
  const current = await read()
  const open = action === 'open'
  const change = action !== 'status' && (open !== current.open || (open && current.locked))
  const effect = open
    ? 'Open enrollment for eligible host generations and reset failed attempts. A fresh installer code is still required.'
    : 'Close enrollment and revoke any unspent install grant. Already authorized installs and existing hosts keep running.'
  if (!change || preview) {
    return { data: { ...current, changed: false, ...(preview && { wouldChange: change, effect: change ? effect : null }) },
      text: [describe(current), ...(change ? [effect, 'Preview only.'] : action === 'status' ? [] : ['No change needed.'])].join('\n') }
  }
  if (!io.interactive && !io.yes) throw new Stop('Enrollment change requires explicit approval.', 'input_required', 3, {
    resolution: 'Check the preview with the owner. Add --yes only after approval.',
    effect, retry: command + ' --dry-run --allow-providers --allow-vaults' + (io.json ? ' --json' : ''),
  })
  io.log(describe(current))
  io.log(effect)
  await io.confirm('Confirm the lab address and recorded generations match the intended inventory?', true)
  const reason = 'Enrollment change unconfirmed. Run homelab enrollment status before retrying.'
  try {
    check((await client.set(open))?.open === open, reason)
    const verified = await read()
    check(verified.open === open && (!open || !verified.locked), reason)
    return { data: { ...verified, changed: true }, text: describe(verified) }
  } catch {
    throw new Stop(reason, 'unconfirmed')
  }
}
