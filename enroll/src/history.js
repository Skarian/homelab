import { hostFailure, rejected, requestObject } from './diagnostics.js'
import { operator } from './health.js'

// Only the owner workflow can claim a restore. The operations credential
// can read private history and prepare inert, short-lived requests.
const response = (body, status = 200) => Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } })
const valid = (pattern, s) => typeof s === 'string' && pattern.test(s)
const host = s => valid(/^[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/, s)
const vm = n => Number.isSafeInteger(n) && n >= 100 && n <= 999999999 && ![9001, 9002, 9003, 9101, 9102].includes(n)
const point = s => valid(/^vm\/[1-9]\d{2,8}\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/, s) &&
  vm(Number(s.split('/')[1])) && Number.isFinite(Date.parse(s.split('/')[2]))
const runId = s => valid(/^[1-9]\d{0,19}$/, s)
const verified = (store, name, generation) => {
  const record = store.kv.get('host:' + name)
  return host(name) && record?.name === name && record.state === 'verified' &&
    Number.isSafeInteger(generation) && generation > 0 && record.generation === generation &&
    JSON.parse(store.env.HOSTS ?? '{}')[name]?.generation === generation
}
const read = store => store.kv.get('history') ?? []
// Backups report often and in bulk. They must not push out restore requests
// or the record of a retired VM's last backup.
const save = (store, rows) => {
  const keep = new Set([true, false].flatMap(backup => rows.filter(row => (row.kind === 'backup') === backup).slice(-512)))
  store.kv.put('history', rows.filter(row => keep.has(row)))
}
const add = (store, event) => save(store, [...read(store), { ...event, at: Date.now() }])

export function recordBackup(store, source, generation, body, token) {
  // Keep accepting old reporters until the first full deploy replaces them.
  let report
  if (['success', 'failed', 'failure', 'exit-code'].includes(body))
    report = { result: body === 'success' ? 'success' : 'failed', points: [] }
  else try { report = JSON.parse(body) } catch { return { error: 'Backup report must be valid JSON' } }
  if (!['success', 'failed'].includes(report?.result)) return { error: 'Backup result must be success or failed' }
  if (!Array.isArray(report.points) || report.points.length > 512)
    return { error: 'Backup points must be an array of at most 512 snapshots' }
  const index = report.points.findIndex(snapshot => !point(snapshot))
  if (index !== -1) return { error: 'Invalid VM snapshot at backup points index ' + index }
  const rows = read(store), at = Date.now()
  for (const snapshot of report.points) rows.push({ at, kind: 'backup', source, generation, snapshot, result: 'success' })
  if (!report.points.length || report.result === 'failed')
    rows.push({ at, kind: 'backup', source, generation, result: report.result })
  save(store, rows)
  if (report.result === 'failed') hostFailure(store, 'VM backup', source, generation, report.diagnostic, token)
  return report.result
}

export async function history(request) {
  if (!operator(this, request))
    return response({ error: 'unauthorized' }, 401)
  if (request.method === 'GET') return response(read(this))
  const { source, snapshot, destination, generation, target, storage } = await requestObject(request)
  const refuse = (reason, status) => rejected(this, 'Request VM restore', reason, status)
  if (!host(source) || !host(destination)) return refuse('Invalid source or destination host name')
  if (!point(snapshot)) return refuse('Invalid VM snapshot ID or backup timestamp')
  if (!vm(target)) return refuse('Restore target VM ID is invalid or reserved')
  if (Number(snapshot.split('/')[1]) === target) return refuse('Restore target must differ from the source VM ID')
  if (!valid(/^[A-Za-z][A-Za-z0-9._-]{0,63}$/, storage)) return refuse('Invalid restore storage ID')
  if (!verified(this, destination, generation)) return refuse('Restore destination generation is not verified', 409)
  if (!this.kv.get('writer:' + source)) return refuse('No commissioned backup writer for the source host', 409)
  const id = crypto.randomUUID().replaceAll('-', '')
  add(this, { kind: 'restore', id, source, snapshot, destination, generation, target, storage, result: 'requested' })
  return response({ id })
}

export async function writer(request, source) {
  const { machine, generation } = await requestObject(request)
  if (!valid(/^[0-9a-f]{32}$/, machine)) return rejected(this, 'Register backup writer', 'Invalid machine identity', 409)
  if (!verified(this, source, generation))
    return rejected(this, 'Register backup writer', 'Source generation is not verified', 409)
  // A pointer to the currently commissioned vault item, never a credential.
  this.kv.put('writer:' + source, { machine, generation })
  return response({ recorded: true })
}

export async function retire(request, source) {
  const { snapshot, generation, result, run, commit } = await requestObject(request)
  const refuse = (reason, status) => rejected(this, 'Record VM retirement', reason, status, runId(run) ? { run } : {})
  if (!point(snapshot)) return refuse('Invalid final backup snapshot')
  if (!runId(run) || !valid(/^[a-f0-9]{40}$/, commit)) return refuse('Invalid workflow run ID or commit')
  if (!['prepared', 'deleted', 'unconfirmed'].includes(result)) return refuse('Unknown retirement outcome')
  if (!verified(this, source, generation)) return refuse('Source generation is not verified', 409)
  if (this.kv.get('writer:' + source)?.generation !== generation) return refuse('Backup writer generation has changed', 409)
  add(this, { kind: 'retire', source, generation, snapshot, result, run, commit })
  return response({ recorded: true })
}

export async function restore(request, step) {
  const { id, run, result } = await requestObject(request)
  const refuse = (reason, status = 409) => rejected(this, 'Run VM restore', reason, status, runId(run) ? { run } : {})
  if (!valid(/^[0-9a-f]{32}$/, id) || !runId(run)) return refuse('Invalid restore request ID or workflow run ID', 400)
  // The claim and its durable write have no intervening await. Losing the
  // response consumes the request. Never replay an ambiguous operation.
  const rows = read(this)
  const job = rows.find(row => row.kind === 'restore' && row.id === id)
  if (!job) return refuse('Restore request not found in recent history')
  const now = Date.now()
  if (step === 'claim') {
    const writer = this.kv.get('writer:' + job.source)
    if (!writer) return refuse('Source backup writer is no longer registered')
    if (job.result !== 'requested') return refuse('Restore request has already been claimed')
    if (now < job.at || now - job.at > 3600000) return refuse('Restore request is outside its one-hour window')
    if (!verified(this, job.destination, job.generation)) return refuse('Restore destination generation changed or is unverified')
    Object.assign(job, { run, result: 'running', started: now })
    save(this, rows)
    return response({ job, writer })
  }
  if (step !== 'finish') return refuse('Expected claim or finish')
  if (job.run !== run || job.result !== 'running') return refuse('The restore is not running under this workflow run ID')
  if (!['isolated', 'refused', 'unconfirmed'].includes(result)) return refuse('Unknown restore outcome')
  Object.assign(job, { result, finished: now })
  save(this, rows)
  return response({ recorded: true })
}
