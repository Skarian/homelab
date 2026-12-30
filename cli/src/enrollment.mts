import { reviewReads } from './doctor.mts'
import { check, IO, isId, repoPattern, safe, Stop, usage, type Data } from './io.mts'
import { hostName, Lab } from './lab.mts'
import { badge, fields, heading, table, utc, type Result } from './output.mts'

// Progress details vary with the deployed Worker. Leave out anything unexpected.
function activity({ phase, stage, last_seen, retry, dispatch, run }: Data) {
  const short = (value: unknown) => typeof value === 'string' && value.length <= 200 ? value : undefined
  return JSON.parse(JSON.stringify({
    phase: short(phase), stage: short(stage), lastSeen: Number.isFinite(Date.parse(last_seen)) ? last_seen : undefined,
    retries: isId(retry?.count) && isId(retry.code) ? { step: short(retry.phase), count: retry.count, exit: retry.code } : undefined,
    dispatch: ['refused', 'unconfirmed'].includes(dispatch) ? dispatch : undefined, run: isId(Number(run)) ? Number(run) : undefined,
  }))
}

function progress(host: Data) {
  const { phase, stage, lastSeen, retries, dispatch, run } = host
  if (host.state === 'verified' || !(lastSeen || phase || dispatch)) return []
  return [[host.name + ': ' + safe(stage || (phase ? 'step ' + phase : 'waiting')), lastSeen && 'last contact ' + utc(lastSeen),
    retries && `failed ${retries.count} time${retries.count > 1 ? 's' : ''} at ${safe(retries.step ?? 'an unknown step')} (exit ${retries.exit})`,
    dispatch === 'refused' && 'GitHub refused the deployment, retrying', dispatch === 'unconfirmed' && 'checking GitHub for the deployment',
    run && 'run ' + run].filter(Boolean).join(', ')]
}

function snapshot(domain: string, response: Data) {
  const reason = 'Unexpected enrollment response. Check the lab domain and deployed enrollment Worker.'
  check(response?.domain === domain && typeof response.open === 'boolean' && typeof response.locked === 'boolean' &&
    [undefined, true].includes(response.stale) && Array.isArray(response.hosts), reason)
  const hosts = response.hosts.map(({ name, generation, recorded, state, ...detail }: Data) => {
    check(typeof name === 'string' && hostName.test(name) && isId(generation) &&
      (recorded === null || isId(recorded)) &&
      ['pending', 'answered', 'registered', 'joined', 'verified'].includes(state), reason)
    return { name, generation, recorded, state, ...activity(detail) }
  })
  return { url: 'https://enroll.' + domain, open: response.open, locked: response.locked, hosts, stale: response.stale === true }
}

const sameHosts = (a: readonly Data[], b: readonly Data[]) => a.length === b.length &&
  a.every(host => b.some(row => row.name === host.name && row.generation === host.generation))

function hostBadge(state: string) {
  if (state === 'verified') return badge(state, 'good')
  if (state === 'pending') return badge(state, 'muted')
  return badge(state, 'warn')
}

function describe(view: ReturnType<typeof snapshot>) {
  const gate = !view.open
    ? badge('closed', 'muted')
    : view.locked
      ? badge('locked after failed codes', 'bad')
      : view.stale
      ? badge('hosts changed, approve again', 'warn')
      : badge('open', 'good')
  return [
    fields({ Enrollment: gate, 'USB address': view.url }),
    table(
      ['HOST', 'DECLARED', 'RECORDED', 'STATE'],
      view.hosts.map(({ name, generation, recorded, state }) => [name, generation, recorded, hostBadge(state)]),
      'No hosts are declared in hosts.json yet. Add a host and deploy before opening enrollment.',
    ),
    ...view.hosts.flatMap(progress),
  ].join('\n\n')
}

export async function enrollment(io: IO, action: string, args: Data): Promise<Result> {
  usage(!args.repo || repoPattern.test(args.repo), 'Use owner/repository for --repo.')
  const preview = !!args['dry-run']
  const repoFlag = args.repo ? ' --repo ' + args.repo : ''
  const applyCmd = 'homelab enrollment ' + action + repoFlag
  const command = applyCmd + (preview ? ' --dry-run' : '')
  await reviewReads(
    io, 'providers',
    'Read GitHub variables to find your enrollment domain and vault binding. Read-only check.',
    args['allow-providers'], command, 'Check GitHub repository settings?', 'GitHub check (read-only)',
  )
  const lab = await Lab.open(io, args.repo)
  await reviewReads(
    io, 'vaults',
    `Read the 1Password setup record and deployment login for ${lab.domain}, then query https://enroll.${lab.domain}/status.\n1Password may prompt to unlock. Read-only check.`,
    args['allow-vaults'], command + ' --allow-providers', `Check 1Password and enrollment status for ${lab.domain}?`, 'Enrollment check (read-only)',
  )
  const spin = io.spin(`Reading enrollment status for ${lab.domain}...`)
  let client: Awaited<ReturnType<Lab['enrollmentClient']>>
  let read: () => Promise<ReturnType<typeof snapshot>>
  let current: ReturnType<typeof snapshot>
  try {
    client = await lab.enrollmentClient()
    read = async () => snapshot(lab.domain, await client.read())
    current = await read()
    spin.done('Enrollment status loaded')
  } catch (err) {
    spin.fail('Could not read enrollment status')
    throw err
  }
  const open = action === 'open'
  const change = action !== 'status' && (open !== current.open || (open && (current.locked || current.stale)))
  const effect = open
    ? 'Opens enrollment for eligible hosts and clears any failed-code lockout. A fresh installer code is still required on the machine.'
    : 'Closes enrollment and cancels unused install grants. Already running hosts and active installs keep running.'
  if (!change || preview) {
    const tail = change
      ? [effect, 'Preview only. Run ' + applyCmd + ' to apply.']
      : action === 'status'
        ? []
        : [open ? 'Enrollment is already open.' : 'Enrollment is already closed.']
    return {
      data: { ...current, changed: false, ...(preview && { wouldChange: change, effect: change ? effect : null }) },
      text: [heading('Enrollment status'), describe(current), ...tail].join('\n\n'),
    }
  }
  if (!io.interactive && !io.yes) throw new Stop('Approval required before changing enrollment.', 'input_required', 3, {
    resolution: 'Review the preview first, then add --yes once approved.',
    effect, retry: applyCmd + ' --dry-run --allow-providers --allow-vaults' + (io.json ? ' --json' : ''),
  })
  io.note(describe(current) + '\n\n' + effect, open ? 'Open enrollment' : 'Close enrollment')
  await io.confirm(
    open
      ? 'Confirm the USB address and host generations match, and open enrollment?'
      : 'Close enrollment now?',
    { allowYes: true, active: open ? 'Yes, open' : 'Yes, close', inactive: 'No, cancel' },
  )
  const reason = 'Enrollment change could not be confirmed. Run homelab enrollment status' + repoFlag + ' before retrying.'
  const applySpin = io.spin(open ? 'Opening enrollment...' : 'Closing enrollment...')
  try {
    check((await client.set(open, current.hosts.map(({ name, generation, recorded, state }: Data) => ({ name, generation, recorded, state }))))?.open === open, reason)
    const verified = await read()
    // A Worker deployed before approvals were bound ignores the reviewed list.
    if (open && (verified.stale || !sameHosts(current.hosts, verified.hosts))) {
      check((await client.set(false))?.open === false, reason)
      throw new Error('HTTP 409: hosts changed while opening enrollment')
    }
    check(verified.open === open && (!open || !verified.locked), reason)
    applySpin.done(open ? 'Enrollment is now open' : 'Enrollment is now closed')
    return { data: { ...verified, changed: true }, text: heading(open ? 'Enrollment opened' : 'Enrollment closed') + '\n\n' + describe(verified) }
  } catch (error) {
    io.diagnostics.capture('Confirm enrollment settings', error)
    if (open && error instanceof Error && /HTTP 409\b/.test(error.message)) {
      applySpin.fail('Enrollment not opened')
      throw new Stop('The hosts changed after you reviewed them, so enrollment was not opened.', 'changed', 1, {
        resolution: 'Review the current hosts, then approve again.',
        effect: 'Enrollment stays closed until you approve the current hosts.', retry: applyCmd,
      })
    }
    applySpin.fail('Enrollment change unconfirmed')
    throw new Stop(reason, 'unconfirmed')
  }
}
