import { hostFailure, record, rejected, requestObject, validAttempt } from './diagnostics.js'

const minute = 60_000, day = 1440 * minute
const key = 'monitor'
const backupJobs = ['verify', 'gc']
const jobStates = ['ok', 'pending', 'failed', 'overdue', 'unknown', 'disabled']
const read = store => store.kv.get(key) ?? {
  enabled: false, since: Date.now(), reports: {}, jobs: {}, active: [], mailed: [], history: [],
}
const diff = (from, to) => [
  ...to.filter(id => !from.includes(id)).map(id => ({ id, open: true })),
  ...from.filter(id => !to.includes(id)).map(id => ({ id, open: false })),
]

export const overdue = (b, now) => b &&
  now - Math.min(Date.parse(b.at), Date.parse(b.lastSuccess ?? b.since ?? b.at)) >= 30 * 60 * minute

const jobId = id => ['maintenance/overdue', 'maintenance/failed', 'deployment/failed',
  'dispatch/failed', 'dispatch/expiring'].includes(id)

function packages(prefix, sample, previous, active) {
  if (sample.updates === null || sample.security === null) active.push(prefix + 'updates-unknown')
  if (sample.security || (sample.security === null && previous.includes(prefix + 'security')))
    active.push(prefix + 'security')
}

// A read-only GitHub call cannot prove that the token can dispatch Deploy.
// Check the exact workflow, with every job disabled, even during long quiet periods.
export async function checkDispatch(store, now, force = false, failure = {}) {
  const monitoring = store.env.MONITORING === 'true'
  if (!force && !monitoring) return
  const state = read(store)
  const previous = state.jobs.dispatch
  const identity = await store.dispatchIdentity()
  if (!force && previous && identity === state.dispatchIdentity && now - previous.at < (previous.ok ? 7 * day : 360 * minute))
    return previous?.ok
  let result
  try {
    result = await store.dispatchDeploy('dispatch check', true, failure)
  } catch (error) {
    failure.id = record(store, 'Check GitHub deployment dispatch', error)
    console.error('dispatch check unconfirmed', failure.id)
  }
  const ok = Number.isSafeInteger(result?.run) && result.run > 0
  if (!ok && !failure.id)
    failure.id = record(store, 'Check GitHub deployment dispatch', 'No valid workflow run ID was returned')
  if (monitoring) {
    // This value is private to the monitor and never part of an alert or export.
    state.dispatchIdentity = identity
    state.jobs.dispatch = {
      at: now, ok, run: ok ? String(result.run) : undefined,
      lastSuccess: ok ? now : previous?.lastSuccess,
      expires: ok ? result.expires : previous?.expires,
    }
    refresh(store, state, now)
  }
  return ok
}

function refresh(store, state, now) {
  const active = [], down = {}
  const hosts = JSON.parse(store.env.HOSTS ?? '{}')
  // Retirement is not a recovery. Drop the old report and its pending mail.
  const tracked = id => jobId(id) || Object.hasOwn(hosts, id.split('/')[0])
  state.active = state.active.filter(tracked)
  state.mailed = state.mailed.filter(tracked)
  for (const name of Object.keys(state.reports)) if (!Object.hasOwn(hosts, name)) delete state.reports[name]
  state.backups = {}
  for (const [name, config] of Object.entries(hosts)) {
    const host = store.kv.get('host:' + name)
    if (!host && !state.reports[name]) continue
    if (state.reports[name]?.generation !== config.generation)
      state.reports[name] = { generation: config.generation, waiting: now }
    const report = state.reports[name]
    if (host?.generation !== config.generation || host?.state !== 'verified') {
      // Preserve incidents until a replacement has actually been verified.
      active.push(...state.active.filter(id => !jobId(id) && id.startsWith(name + '/') && id !== name + '/enrollment'))
      report.waiting ??= now
      if (now - report.waiting >= 15 * minute) active.push(name + '/enrollment')
      continue
    }
    const expiry = Date.parse(host.device_key_expiry)
    if (Number.isFinite(expiry) && expiry - now < 14 * day) active.push(name + '/device-key')
    if (host.backup) {
      state.backups[name] = host.backup
      if (host.backup.failed) active.push(name + '/backup-failed')
      if (overdue(host.backup, now)) active.push(name + '/backup-overdue')
    }
    if (now - (report.at ?? report.waiting) >= 15 * minute) active.push(name + '/offline')
    // The host answers but cannot measure itself. Its last sample is not current.
    if (report.collectionFailures >= 2) active.push(name + '/collection')
    if (!report.at) continue
    delete report.waiting
    if (report.storage >= 90) active.push(name + '/storage')
    if (report.metadata >= 90) active.push(name + '/metadata')
    if (report.diskErrors) active.push(name + '/disk')
    const scan = name + '/spare-scan'
    if (['pending', undefined].includes(report.spareScan) ? state.active.includes(scan)
      : report.spareScan !== 'ok') active.push(scan)
    packages(name + '/', report, state.active, active)
    for (const [role, sample] of Object.entries(report.appliances ?? {})) {
      const prefix = name + '/' + role + '/'
      // Setup and a planned reboot leave a platform VM unready for a while.
      // Give it as long as a silent host before alerting.
      if (!sample?.ready) down[prefix] = state.down?.[prefix] ?? now
      const offline = !sample?.ready &&
        (state.active.includes(prefix + 'offline') || now - down[prefix] >= 15 * minute)
      if (offline) active.push(prefix + 'offline')
      if (!sample) {
        // Losing the guest agent does not repair a bad certificate or apply updates.
        active.push(...state.active.filter(id => id.startsWith(prefix) && id !== prefix + 'offline'))
        continue
      }
      packages(prefix, sample, state.active, active)
      if (role === 'backup') {
        for (const job of backupJobs) {
          const id = prefix + job
          // An in-progress retry or older collector cannot certify recovery.
          if (['pending', undefined].includes(sample[job]) ? state.active.includes(id)
            : !['ok', 'disabled'].includes(sample[job])) active.push(id)
        }
      }
      const certificate = state.active.includes(prefix + 'certificate')
      if (sample.expires === null ? !sample.ready && certificate
        : sample.expires * 1000 - now < 14 * day && (sample.ready || offline || certificate))
        active.push(prefix + 'certificate')
    }
  }
  for (const [name, job] of Object.entries(state.jobs)) if (!job.ok) active.push(name + '/failed')
  if (state.jobs.dispatch?.expires - now < 14 * day) active.push('dispatch/expiring')
  if (now - (state.jobs.maintenance?.lastSuccess ?? state.since) >= 35 * day) active.push('maintenance/overdue')
  for (const event of diff(state.active, active)) {
    state.history.push({ ...event, at: now, muted: !state.enabled })
  }
  state.active = active
  state.down = down
  state.history = state.history.slice(-100)
  store.kv.put(key, state)
  return state
}

const validCount = n => Number.isSafeInteger(n) && n >= 0
const nullableCount = n => n === null || validCount(n)
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100
const refused = () => new Response('unauthorized', { status: 401 })

export async function report(request, name) {
  if (this.env.MONITORING !== 'true') return refused()
  const host = this.kv.get('host:' + name)
  const generation = host?.generation
  if (!generation || !await this.reporter(request, name, generation)) return refused()
  const body = await requestObject(request)
  const invalid = reason => rejected(this, 'Accept host report', reason, 400, { host: name, generation })
  const current = this.kv.get('host:' + name)
  if (current?.generation !== generation || !['joined', 'verified'].includes(current.state)) return refused()
  const failure = () => hostFailure(this, 'Host health', name, generation, body.diagnostic,
    request.headers.get('Authorization').slice(7))
  if (body.collectionFailed === true && typeof body.diagnostic?.message === 'string') {
    if (!body.diagnostic.message.trim()) return invalid('Expected a collection error')
    const saved = failure()
    const state = read(this), at = Date.now()
    const last = state.reports[name]?.generation === generation ? state.reports[name] : { generation, waiting: at }
    state.reports[name] = { ...last, collectionFailures: (last.collectionFailures ?? 0) + 1, failedAt: at }
    refresh(this, state, at)
    return saved ? new Response('failure recorded') : new Response('failure could not be saved', { status: 503 })
  }
  const { storage, metadata, diskErrors, diskUnknown, updates, security, spareScan } = body
  if (spareScan !== undefined && !['ok', 'pending', 'failed', 'unknown'].includes(spareScan))
    return invalid('Unknown spareScan status')
  const at = Date.now()
  const bad = Object.entries({ storage, metadata, diskErrors, diskUnknown, updates, security }).filter(([key, value]) => {
    if (key === 'storage' || key === 'metadata') return !percent(value)
    if (key === 'diskErrors' || key === 'diskUnknown') return !(key === 'diskUnknown' && value === undefined) && !validCount(value)
    return !nullableCount(value)
  })
  if (bad.length) return invalid('Invalid host measurements for ' + bad.map(([key]) => key).join(', '))
  const appliances = {}
  if (body.appliances !== undefined) {
    if (!body.appliances || typeof body.appliances !== 'object' || Array.isArray(body.appliances))
      return invalid('Expected an object containing appliance reports')
    for (const [role, sample] of Object.entries(body.appliances)) {
      if (role !== 'management' && role !== 'backup') return invalid('Unknown appliance role')
      if (sample === null) {
        appliances[role] = null
        continue
      }
      const { ready, updates, security, expires } = sample
      if (typeof ready !== 'boolean') return invalid(role + ' readiness must be a boolean')
      if (![updates, security, expires].every(nullableCount)) return invalid(role + ' has invalid update or expiry counts')
      appliances[role] = { ready, updates, security, expires }
      if (role === 'backup' && backupJobs.some(job => job in sample)) {
        if (!backupJobs.every(job => jobStates.includes(sample[job]))) return invalid('Missing or invalid PBS verify or GC state')
        for (const job of backupJobs) appliances[role][job] = sample[job]
      }
    }
  }
  if (body.diagnostic) failure()
  const state = read(this)
  const previous = state.reports[name]
  const waiting = previous?.generation === generation ? previous.waiting : undefined
  // An older collector cannot confirm recovery. New collectors send {} after removal.
  if (body.appliances === undefined && previous?.generation === generation)
    for (const role of Object.keys(previous.appliances ?? {})) appliances[role] = null
  state.reports[name] = { at, generation, waiting, storage, metadata, diskErrors, diskUnknown, spareScan, updates, security, appliances }
  refresh(this, state, at)
  return new Response('ok')
}

export async function event(request, name) {
  if (this.env.MONITORING !== 'true') return refused()
  if (!['deployment', 'maintenance'].includes(name)) return rejected(this, 'Accept workflow event', 'Unknown workflow name')
  const body = await requestObject(request)
  if (typeof body?.ok !== 'boolean') return rejected(this, 'Accept workflow event', 'Expected a boolean ok field')
  if (typeof body.run !== 'string' || !/^[1-9][0-9]{0,19}$/.test(body.run))
    return rejected(this, 'Accept workflow event', 'Expected a numeric workflow run ID')
  if (!validAttempt(body.attempt)) return rejected(this, 'Accept workflow event', 'Expected a positive run attempt')
  const attempt = body.attempt == null ? {} : { attempt: String(body.attempt) }
  const state = read(this), at = Date.now(), previous = state.jobs[name]
  if (previous && (BigInt(body.run) < BigInt(previous.run) ||
      (body.run === previous.run && Number(attempt.attempt) < Number(previous.attempt)))) return new Response('superseded')
  const lastSuccess = body.ok ? at : state.jobs[name]?.lastSuccess
  state.jobs[name] = { at, ok: body.ok, run: body.run, ...attempt, lastSuccess }
  if (!body.ok) record(this, name, 'The workflow reported a failure. See the failed job and step for this run.', { run: body.run, ...attempt })
  refresh(this, state, at)
  return new Response('ok')
}

// Inventory and history work on every lab. Only alerts need monitoring.
export function operator(store, request) {
  return !!store.env.OPERATIONS_TOKEN && request.headers.get('Authorization') === 'Bearer ' + store.env.OPERATIONS_TOKEN
}

// Project only the public TLS anchor and tailnet address needed by the
// read-only PVE client. Never send the enrollment record or an old binding.
export function inventory(request) {
  if (!operator(this, request)) return refused()
  const hosts = Object.entries(JSON.parse(this.env.HOSTS ?? '{}')).map(([name, { generation }]) => {
    const host = this.kv.get('host:' + name)
    if (host?.name !== name || host.generation !== generation)
      return { name, generation, state: 'pending' }
    const row = { name, generation, state: host.state }
    return host.state === 'verified' ? { ...row, address: host.address, ca: host.ca } : row
  })
  return Response.json({ domain: this.env.DOMAIN, hosts }, { headers: { 'Cache-Control': 'no-store' } })
}

export async function alerts(request) {
  if (!operator(this, request)) return refused()
  if (this.env.MONITORING !== 'true') return new Response('monitoring is disabled', { status: 409 })
  const body = request.method === 'PUT' ? await requestObject(request) : null
  const state = read(this)
  if (request.method === 'PUT') {
    if (typeof body?.enabled !== 'boolean') return rejected(this, 'Change alert delivery', 'Expected a boolean enabled field')
    if (body.enabled && !this.env.ALERT_TO) return rejected(this, 'Change alert delivery', 'Alert email is not configured', 409)
    state.enabled = body.enabled
  }
  const { enabled, reports, backups, jobs, active, history } = refresh(this, state, Date.now())
  return Response.json({ enabled, reports, backups, jobs, active, history }, { headers: { 'Cache-Control': 'no-store' } })
}

// Only the scheduled handler can send. A refused handoff leaves the delta pending.
export async function tick(store, now, send) {
  if (store.env.MONITORING !== 'true') return
  const state = refresh(store, read(store), now)
  if (!state.enabled || !store.env.ALERT_TO) return
  const changes = diff(state.recipient === store.env.ALERT_TO ? state.mailed : [], state.active)
  if (!changes.length) return
  const text = changes.map(({ open, id }) => {
    const job = jobId(id) && state.jobs[id.split('/')[0]]
    const run = job?.run ? ' https://github.com/' + store.env.GITHUB_REPO + '/actions/runs/' + job.run : ''
    return (open ? 'Alert ' : 'Recovered ') + id + run
  }).join('\n')
  await send({ from: 'alerts@' + store.env.DOMAIN, to: store.env.ALERT_TO, subject: 'Home Lab status', text })
  const latest = read(store)
  latest.recipient = store.env.ALERT_TO
  latest.mailed = state.active
  store.kv.put(key, latest)
}
